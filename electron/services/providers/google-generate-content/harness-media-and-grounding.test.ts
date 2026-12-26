// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

import {
  createHarnessCore,
  decodeHarnessSessionSnapshot,
  type HarnessModelRequest,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import {
  assertGoogleDocumentSize,
  classifyGoogleMultimodalFileMimeType,
  createHbsStoredFileContentUrl,
  parseGoogleMultimodalSliceInput,
} from '@shared/providers/googleMultimodalFiles'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { normalizeProviderActivities } from '@shared/providers/providerActivity'
import { GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'

import { projectHarnessCoreMessagesForRenderer } from '../../persistence/database/harness-core-message-renderer-projection'
import { projectHarnessTranscriptToHbsDbMessages } from '../../persistence/database/hbs-harness-message-codec'
import { projectRendererHistoryMessage } from '../../persistence/renderer-message-page-read-model'
import type { ProviderRequestManifest } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { collectModelEvents, createSseResponse } from '../test-support'
import { supportsGoogleNativeFileSlicing } from './endpoint'
import {
  applyResolvedGoogleFiles,
  resolveGoogleHarnessRequestFiles,
  withoutGoogleMediaRead,
} from './file-media'
import { createGoogleGenerateContentWireRequest } from './harness-model'
import {
  TINY_PNG_BASE64,
  collectCoreEvents,
  geminiPrompt,
  generateContentFixture,
  googleConfig,
  readRequestJson,
  sseTextCandidate,
  vertexConfig,
} from './test-support/generate-content-fixture'
import { clearGeminiUploadedFilesCacheForTesting, createGoogleGenerateContentTransport } from './wire-client'

afterEach(() => {
  clearGeminiUploadedFilesCacheForTesting()
  vi.restoreAllMocks()
})

describe('Google GenerateContent file alignment, slicing, and media uploads', () => {
  it('keeps resolved files and later uploads aligned when image preparation inserts notices', () => {
    const picture = { type: 'image' as const, source: { type: 'base64' as const, data: 'AAAA', mediaType: 'image/png' as const } }
    const file = { type: 'file' as const, source: { type: 'url' as const, url: 'hongbaoshu://attachment/a', mediaType: 'application/pdf' } }
    const uploaded = { ...picture, source: { type: 'url' as const, url: 'https://example.com/image', mediaType: 'image/png' as const } }
    const pdf = { ...file, source: { type: 'base64' as const, data: 'Zg==', mediaType: 'application/pdf' } }
    const notice = { type: 'text' as const, text: 'send copy' }
    const make = (content: HarnessModelRequest['messages'][number]['content']) => geminiPrompt({ messages: [{ role: 'user', content }], context: [{ content }] })
    const result = applyResolvedGoogleFiles(make([picture, notice, file, picture]), make([picture, file, picture]), make([picture, pdf, uploaded]))
    for (const entry of [...result.messages, ...result.context]) expect(entry.content).toEqual([picture, notice, pdf, uploaded])
  })

  it('keeps disabled and other-provider media out of uploads while preserving documents, calls and results', async () => {
    const bodies: ReturnType<typeof createGoogleGenerateContentWireRequest>[] = []
    const provider = generateContentFixture(googleConfig({ model: 'gemini-4-carbon' }), async (url, init) => {
      expect(String(url)).toContain(':streamGenerateContent')
      bodies.push(await new Response(init!.body).json())
      return sseTextCandidate()
    })
    const ref = createHbsStoredFileContentUrl({ byteLength: 4, id: 'a'.repeat(32), sha256: `sha256:${'a'.repeat(64)}` }, 'openai')
    const input = geminiPrompt({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Review assets' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'r1', name: 'media_read', arguments: {}, argumentsJson: '{}' }] },
        {
          role: 'tool',
          toolResult: { callId: 'r1', toolName: 'media_read', status: 'completed', isError: false },
          content: [
            { type: 'text', text: 'retained receipt' },
            { type: 'file', source: { type: 'url', mediaType: 'video/mp4', url: ref } },
            { type: 'file', source: { type: 'base64', mediaType: 'audio/wav', data: 'QUJDRA==' }, slice: { audio: { startOffsetSeconds: 0.2, endOffsetSeconds: 0.7 } } },
            { type: 'file', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' } },
          ],
        },
      ],
    })
    const off = await collectModelEvents(withoutGoogleMediaRead(provider.harnessModel).stream(input))
    const on = await collectModelEvents(provider.harnessModel.stream(input))
    expect([...off, ...on].filter((event) => event.type === 'error')).toEqual([])
    const response = (index: number) => bodies[index]!.contents[2]!.parts[0]!.functionResponse
    expect(response(0)).toMatchObject({ name: 'media_read', response: { result: expect.stringContaining('retained receipt') } })
    expect(response(0)?.parts).toEqual([{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK' } }])
    expect(response(1)?.parts?.[0]).toMatchObject({ inlineData: { mimeType: 'audio/wav' }, audioMetadata: { startOffset: '0.2s', endOffset: '0.7s' } })
    expect(JSON.stringify(bodies)).not.toContain('hongbaoshu://stored-file')
    expect(JSON.stringify(response(1))).toContain('another provider')
    provider.updateConfig(vertexConfig('fixture', { model: 'gemini-3.8-flash' }))
    const older = await collectModelEvents(provider.harnessModel.stream(input))
    expect(older.filter((event) => event.type === 'error')).toEqual([])
    expect(response(2)?.parts).toEqual(response(0)?.parts)
    expect(JSON.stringify(response(2))).toContain('cannot replay native media')
  })

  it('sends a large multimodal body as bounded UTF-8 parts with exact original content', async () => {
    const data = 'QUJD'.repeat(1024 * 1024 + 1)
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.body).toBeInstanceOf(Blob)
      const wire = JSON.parse(await (init!.body as Blob).text())
      expect(wire.contents[0].parts).toEqual([{ text: '中文' }, { inlineData: { mimeType: 'image/png', data } }])
      return sseTextCandidate()
    })
    const provider = generateContentFixture(vertexConfig('inline', { model: 'gemini-2.5-flash' }), fetchMock)
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      modelId: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: '中文' }, { type: 'image', source: { type: 'base64', mediaType: 'image/png', data } }] }],
    })))
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(events.at(-1)?.type).toBe('done')
  })

  it('retains Vertex inline video above 20 MiB before GenerateContent or Interactions selection', async () => {
    const data = 'QUJD'.repeat(Math.ceil(20 * 1024 * 1024 / 3))
    const request = geminiPrompt({ messages: [{ role: 'user', content: [
      { type: 'file', name: 'movie.mp4', source: { type: 'base64', mediaType: 'video/mp4', data } },
    ] }] })
    for (const config of [vertexConfig(), vertexConfig('v', { model: 'gemini-2.5-flash' })]) {
      const transport = createGoogleGenerateContentTransport(config, undefined, vi.fn<typeof fetch>())!
      const resolved = await resolveGoogleHarnessRequestFiles(request, { config, transport, signal: new AbortController().signal })
      const wire = createGoogleGenerateContentWireRequest(config, resolved)
      expect(wire.contents[0]!.parts[0]!.inlineData?.data).toBe(data)
    }
  })

  it('keeps confirmed document limits scoped to their Google endpoint and media type', () => {
    const pdf = classifyGoogleMultimodalFileMimeType('application/pdf')!
    const csv = classifyGoogleMultimodalFileMimeType('text/csv')!
    const size = 50 * 1024 * 1024
    const developer = { apiProvider: 'google', model: 'gemini-4-hydrogen' }
    const vertex = { apiProvider: 'google-vertex', model: 'gemini-4-hydrogen' }
    expect(() => assertGoogleDocumentSize(developer, pdf, size, 'report.pdf')).not.toThrow()
    expect(() => assertGoogleDocumentSize(developer, pdf, size + 1, 'report.pdf')).toThrow(/50 MB/u)
    expect(() => assertGoogleDocumentSize(developer, csv, size + 1, 'dataset.csv')).not.toThrow()
    expect(() => assertGoogleDocumentSize(vertex, pdf, size + 1, 'report.pdf')).not.toThrow()
    expect(() => assertGoogleDocumentSize({ ...vertex, model: 'gemini-2.5-flash' }, pdf, size + 1, 'report.pdf')).not.toThrow()
    expect(() => assertGoogleDocumentSize({ ...vertex, model: 'google/gemini-3.1-pro-preview-customtools' }, pdf, size + 1, 'report.pdf')).toThrow(/50 MB/u)
    expect(() => assertGoogleDocumentSize({ apiProvider: 'relay' }, pdf, size + 1, 'report.pdf')).not.toThrow()
  })

  it.each(['gemini-3.1-pro', 'gemini-4-hydrogen'])('projects per-part mediaResolution on %s user parts and FunctionResponsePart', modelId => {
    const call = { id: 'call-obs-1', name: 'observe', arguments: {}, argumentsJson: '{}' }
    const wire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: modelId }),
      geminiPrompt({
        modelId,
        tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {} } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Check crop' },
              { type: 'image', detail: 'original', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
            ],
          },
          { role: 'assistant', content: [], toolCalls: [call] },
          {
            role: 'tool',
            content: [
              { type: 'text', text: 'snapshot=s1' },
              { type: 'image', detail: 'high', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
            ],
            toolResult: { callId: call.id, toolName: 'observe', status: 'completed', isError: false },
          },
        ],
      }),
    )

    expect(wire.contents[0]!.parts[1]).toEqual({
      inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      mediaResolution: { level: 'MEDIA_RESOLUTION_ULTRA_HIGH' },
    })
    expect(wire.contents[2]!.parts[0]!.functionResponse?.parts).toEqual([{
      inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 },
      mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
    }])
  })

  it('keeps distinct wire names for repeated clips without changing the first slice or source', () => {
    const video = { type: 'file' as const, name: 'clip.mp4',
      source: { type: 'base64' as const, mediaType: 'video/mp4', data: 'AQID' } }
    const second = { ...video, source: { type: 'url' as const, mediaType: 'video/mp4',
      url: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' } }
    const wire = createGoogleGenerateContentWireRequest(googleConfig({ model: 'gemini-helium' }), geminiPrompt({
      tools: [{ name: 'media_read', inputSchema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Compare.' }, { ...video, name: 'clip-2.mp4' }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'a', name: 'media_read', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', toolResult: { callId: 'a', toolName: 'media_read', status: 'completed', isError: false },
          content: [{ ...video, slice: { video: { startOffsetSeconds: 1 } } }] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'b', name: 'media_read', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', toolResult: { callId: 'b', toolName: 'media_read', status: 'completed', isError: false },
          content: [{ ...second, slice: { video: { startOffsetSeconds: 2 } } }, video] },
      ],
    }))
    expect(wire.contents[2].parts[0].functionResponse?.parts).toMatchObject([
      { inlineData: { displayName: 'clip.mp4' }, videoMetadata: { startOffset: '1s' } },
    ])
    expect(wire.contents[4].parts[0].functionResponse?.parts).toMatchObject([
      { fileData: { displayName: 'clip-3.mp4', fileUri: second.source.url }, videoMetadata: { startOffset: '2s' } },
      { inlineData: { displayName: 'clip-4.mp4' } },
    ])
    expect(video.name).toBe('clip.mp4')
  })

  it('projects native File Slicing Controls across PDF, spreadsheet, audio, video, and FunctionResponsePart on AI Studio and Vertex', () => {
    const wire = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-4-neon' }),
      geminiPrompt({
        tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect sliced files' },
              {
                type: 'file',
                name: 'report.pdf',
                detail: 'high',
                source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' },
                slice: { pages: { startPage: 2, endPage: 5, contentLayers: ['page_text', 'page_image'] } },
              },
              {
                type: 'file',
                name: 'budget.xlsx',
                source: { type: 'base64', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: 'UEsDBBQAAAAI' },
                slice: { spreadsheet: { sheetIndex: 1, visibleCells: 'A1:F20', contentLayers: ['data', 'formulas'] } },
              },
              {
                type: 'file',
                name: 'call.mp3',
                source: { type: 'base64', mediaType: 'audio/mp3', data: 'SUQzBAAAAAA=' },
                slice: { audio: { startOffsetSeconds: 12, endOffsetSeconds: 45.5 } },
              },
              {
                type: 'file',
                name: 'demo.mp4',
                source: { type: 'url', mediaType: 'video/mp4', url: 'https://generativelanguage.googleapis.com/v1beta/files/abc123' },
                slice: { video: { startOffsetSeconds: 5, endOffsetSeconds: 30, fps: 1, contentLayers: ['frames', 'transcript'], processing: 'static' } },
              },
              {
                type: 'file',
                name: 'youtube.mp4',
                source: { type: 'url', mediaType: 'video/mp4', url: 'https://youtu.be/abcdeFG_123?feature=share' },
                slice: { video: { startOffsetSeconds: 3, endOffsetSeconds: 9, fps: 2, contentLayers: ['frames'] } },
              },
              {
                type: 'file',
                name: 'lecture.mp4',
                source: { type: 'url', mediaType: 'video/mp4', url: 'https://generativelanguage.googleapis.com/v1beta/files/def456' },
                slice: { video: { processing: 'agentic' } },
              },
            ],
          },
          { role: 'assistant', content: [], toolCalls: [{ id: 'call-read-1', name: 'read', arguments: {}, argumentsJson: '{}' }] },
          {
            role: 'tool',
            toolResult: { callId: 'call-read-1', toolName: 'read', status: 'completed', isError: false },
            content: [
              { type: 'text', text: '{"format":"media"}' },
              {
                type: 'file',
                name: 'slides.pptx',
                detail: 'high',
                source: { type: 'base64', mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', data: 'UEsDBBQAAAAI' },
                slice: { pages: { startPage: 1, endPage: 3, contentLayers: ['page_image'] } },
              },
            ],
          },
        ],
      }),
    )

    expect(wire.contents[0]!.parts).toEqual([
      { text: 'Inspect sliced files' },
      {
        inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK', displayName: 'report.pdf' },
        mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
        documentMetadata: { startPage: 2, endPage: 5, contentLayers: ['PAGE_TEXT', 'PAGE_IMAGE'] },
      },
      {
        inlineData: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: 'UEsDBBQAAAAI', displayName: 'budget.xlsx' },
        spreadsheetMetadata: { sheetIndex: 1, visibleCells: 'A1:F20', contentLayers: ['DATA', 'FORMULAS'] },
      },
      {
        inlineData: { mimeType: 'audio/mp3', data: 'SUQzBAAAAAA=', displayName: 'call.mp3' },
        audioMetadata: { startOffset: '12s', endOffset: '45.5s' },
      },
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc123', displayName: 'demo.mp4' },
        videoMetadata: { startOffset: '5s', endOffset: '30s', fps: 1, contentLayers: ['FRAMES', 'TRANSCRIPT'] },
        mediaProcessing: 'STATIC',
      },
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'https://www.youtube.com/watch?v=abcdeFG_123', displayName: 'youtube.mp4' },
        videoMetadata: { startOffset: '3s', endOffset: '9s', fps: 2, contentLayers: ['FRAMES'] },
      },
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/def456', displayName: 'lecture.mp4' },
        mediaProcessing: 'AGENTIC',
      },
    ])
    expect(wire.contents[2]!.parts[0]).toEqual({
      functionResponse: {
        name: 'read',
        response: { result: '{"format":"media"}' },
        parts: [{
          inlineData: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', data: 'UEsDBBQAAAAI', displayName: 'slides.pptx' },
          mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
          documentMetadata: { startPage: 1, endPage: 3, contentLayers: ['PAGE_IMAGE'] },
        }],
      },
    })

    // Vertex omits Blob.displayName and preserves explicit video processing on REST FunctionResponsePart.
    const vertexWire = createGoogleGenerateContentWireRequest(
      vertexConfig('hbs-proj', { model: 'gemini-4-neon' }),
      geminiPrompt({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'file', name: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' }, slice: { pages: { startPage: 1, endPage: 2 } } },
              { type: 'file', name: 'walkthrough.mp4', source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/walkthrough.mp4' }, slice: { video: { processing: 'agentic' } } },
              { type: 'file', name: 'walkthrough-static.mp4', source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/walkthrough-static.mp4' }, slice: { video: { startOffsetSeconds: 0, endOffsetSeconds: 10 } } },
            ],
          },
          { role: 'assistant', content: [], toolCalls: [{ id: 'call_v1', name: 'read', arguments: {}, argumentsJson: '{}' }] },
          {
            role: 'tool',
            toolResult: { callId: 'call_v1', toolName: 'read', status: 'completed', isError: false },
            content: [
              { type: 'text', text: '{"format":"media"}' },
              { type: 'file', name: 'clip.mp4', source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/clip.mp4' }, slice: { video: { startOffsetSeconds: 2, endOffsetSeconds: 8 } } },
              { type: 'file', name: 'clip-agentic.mp4', source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/clip-agentic.mp4' }, slice: { video: { processing: 'agentic' } } },
            ],
          },
        ],
      }),
    )
    expect(vertexWire.contents[0]!.parts).toEqual([
      { inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK' }, documentMetadata: { startPage: 1, endPage: 2 } },
      { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/walkthrough.mp4' }, mediaProcessing: 'AGENTIC' },
      { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/walkthrough-static.mp4' }, videoMetadata: { startOffset: '0s', endOffset: '10s' } },
    ])
    expect(vertexWire.contents[2]!.parts[0]).toEqual({
      functionResponse: {
        name: 'read',
        response: { result: '{"format":"media"}' },
        parts: [
          { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/clip.mp4' }, videoMetadata: { startOffset: '2s', endOffset: '8s' } },
          { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/clip-agentic.mp4' }, mediaProcessing: 'AGENTIC' },
        ],
      },
    })
  })

  it('enforces Gemini 3+ native file slicing gate, rejects agentic+static mixing, and accepts official audio MIME types', () => {
    expect(supportsGoogleNativeFileSlicing('gemini-helium')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('google/gemini-helium')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('gemini-4-hydrogen')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('gemini-3.8-flash')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('google/gemini-3.1-pro-preview')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('gemini-3-flash-preview')).toBe(true)
    expect(supportsGoogleNativeFileSlicing('gemini-2.5-pro')).toBe(false)
    expect(supportsGoogleNativeFileSlicing('gemini-2.0-flash')).toBe(false)
    expect(supportsGoogleNativeFileSlicing('gemini-3.8-flash-tts')).toBe(false)

    expect(() => parseGoogleMultimodalSliceInput({ video: { processing: 'agentic', fps: 2 } }, 'video')).toThrow(/agentic/u)
    expect(() => parseGoogleMultimodalSliceInput({ video: { processing: 'auto', fps: 2 } }, 'video')).toThrow(/auto/u)
    expect(() => parseGoogleMultimodalSliceInput({ video: { processing: 'auto', start_offset_seconds: 1 } }, 'video')).toThrow(/auto/u)
    expect(classifyGoogleMultimodalFileMimeType('audio/l16')).toEqual({ mimeType: 'audio/l16', category: 'audio' })
    expect(classifyGoogleMultimodalFileMimeType('audio/alaw')).toEqual({ mimeType: 'audio/alaw', category: 'audio' })
    expect(classifyGoogleMultimodalFileMimeType('audio/mulaw')).toEqual({ mimeType: 'audio/mulaw', category: 'audio' })

    const wire3Slice = createGoogleGenerateContentWireRequest(
      googleConfig({ model: 'gemini-3.8-flash' }),
      geminiPrompt({
        messages: [{
          role: 'user',
          content: [{
            type: 'file',
            name: 'spec.pdf',
            detail: 'high',
            source: { type: 'base64', mediaType: 'application/pdf', data: 'JVBERi0xLjQK' },
            slice: { pages: { startPage: 1, endPage: 2 } },
          }],
        }],
      }),
    )
    expect(wire3Slice.contents[0]!.parts[0]).toEqual({
      inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQK', displayName: 'spec.pdf' },
      mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
      documentMetadata: { startPage: 1, endPage: 2 },
    })
  })

  it.each([400, 403, 404])('reuses original image bytes across tool/context hops and repairs a cached file on HTTP %i', async (status) => {
    const small = Buffer.alloc(256 * 1024, 3)
    const large = Buffer.concat([small, Buffer.from([7])])
    const image = (bytes: Buffer) => ({
      type: 'image' as const,
      detail: 'high' as const,
      source: { type: 'base64' as const, data: bytes.toString('base64'), mediaType: 'image/png' },
    })
    const uploads: Buffer[] = []
    const bodies: ReturnType<typeof createGoogleGenerateContentWireRequest>[] = []
    let rejectNext: string | undefined
    const origin = 'https://generativelanguage.googleapis.com'
    const provider = generateContentFixture(googleConfig({ apiKey: 'image-test' }), async (url, init) => {
      if (String(url).endsWith('/upload/v1beta/files')) return new Response(null, { headers: { 'x-goog-upload-url': `${origin}/finalize` } })
      if (String(url).endsWith('/finalize')) {
        expect(new Headers(init?.headers).has('content-length')).toBe(false)
        uploads.push(Buffer.from(init!.body as Uint8Array))
        return Response.json({ file: { uri: `${origin}/v1beta/files/${uploads.length}` } })
      }
      bodies.push(await new Response(init!.body).json())
      if (rejectNext) {
        const message = rejectNext
        rejectNext = undefined
        return Response.json({ error: { message } }, { status })
      }
      return sseTextCandidate()
    })
    const send = async (content: ReturnType<typeof image>[], context: ReturnType<typeof image>[] = []) => {
      const req = geminiPrompt({ messages: [{ role: 'user', content }], context: context.length ? [{ id: 'ctx', content: context }] : [] })
      const manifests: ProviderRequestManifest[] = []
      const stop = observeProviderRequestManifests(req.cacheHint, (m) => manifests.push(m))
      try { expect((await collectModelEvents(provider.harnessModel.stream(req))).at(-1)?.type).toBe('done') } finally { stop() }
      expect(manifests[0]?.promptTokenEstimate.messageTokens).toBeGreaterThan(1000 * (context.length + content.length))
    }
    await send([image(small), image(large)])
    expect(bodies[0]!.contents[0]!.parts[0]!.inlineData?.data).toBe(small.toString('base64'))
    expect(uploads).toHaveLength(1)
    expect(uploads[0]!.equals(large)).toBe(true)

    await send([image(small)], Array.from({ length: 16 }, () => image(small)))
    expect(uploads).toHaveLength(2)
    expect(uploads[1]!.equals(small)).toBe(true)
    const secondParts = bodies[1]!.contents[0]!.parts
    expect(secondParts.filter((part) => part.inlineData)).toHaveLength(16)
    expect(secondParts.filter((part) => part.fileData)).toHaveLength(1)

    for (const message of ['Invalid profile', 'Invalid file format']) {
      const sent = bodies.length
      rejectNext = message
      const rejected = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ messages: [{ role: 'user', content: [image(large)] }] })))
      expect(rejected.at(-1)).toMatchObject({ type: 'error', code: `google_http_${status}`, message })
      expect(bodies).toHaveLength(sent + 1)
      expect(uploads).toHaveLength(2)
    }

    rejectNext = 'File not found or permission denied'
    await send([image(small)])
    expect(uploads).toHaveLength(3)
    expect(bodies.slice(-2).map((body) => body.contents[0]!.parts[0])).toEqual([2, 3].map((id) => ({
      fileData: { fileUri: `${origin}/v1beta/files/${id}`, mimeType: 'image/png' },
      mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
    })))
    await send([image(large)])
    expect(uploads).toHaveLength(3)
  })

  it('uploads a pinned local file in 8 MiB chunks and finalizes at the exact offset', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const dir = await fs.mkdtemp(path.join(parent, 'gemini-chunks-'))
    const filename = path.join(dir, 'audio')
    const first = Buffer.alloc(8 * 1024 * 1024, 7)
    const end = Buffer.from('end')
    const hash = createHash('sha256').update(first).update(end).digest('hex')
    const offsets: string[] = []
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/upload/v1beta/files')) return new Response(null, { headers: { 'x-goog-upload-url': 'https://upload.example/chunks' } })
      const headers = new Headers(init?.headers)
      const command = headers.get('x-goog-upload-command')
      offsets.push(String(headers.get('x-goog-upload-offset')))
      expect(headers.has('content-length')).toBe(false)
      expect(init?.body instanceof Uint8Array && Buffer.from(init.body).equals(command === 'upload' ? first : end)).toBe(true)
      return command === 'upload' ? new Response(null) : Response.json({ file: { name: 'files/test', uri: 'https://example.test/chunked', state: 'ACTIVE' } })
    })
    try {
      await fs.writeFile(filename, first)
      await fs.appendFile(filename, end)
      const handle = await fs.open(filename, 'r')
      try {
        const transport = createGoogleGenerateContentTransport(googleConfig({ apiKey: 'chunk-test', model: 'gemini-4-neon' }), undefined, fetchMock)!
        const input = { handle, byteLength: first.length + end.length, sha256: hash, mimeType: 'audio/flac' }
        await transport.uploadFile(input, { signal: new AbortController().signal })
        expect(offsets).toEqual(['0', String(first.length)])
        await expect(transport.uploadFile({ ...input, sha256: 'invalid' }, { signal: AbortSignal.abort() })).rejects.toThrow()
      } finally {
        await handle.close()
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a small standalone clip inline, but surfaces failed processing of a reusable video', async () => {
    const origin = 'https://generativelanguage.googleapis.com'
    const bodies: unknown[] = []
    const provider = generateContentFixture(googleConfig({ apiKey: 'clip-test', model: 'gemini-4-neon' }), async (url, init) => {
      if (String(url).endsWith('/upload/v1beta/files')) return new Response(null, { headers: { 'x-goog-upload-url': origin + '/finalize' } })
      if (String(url).endsWith('/finalize')) {
        return Response.json({ file: { name: 'files/short', uri: origin + '/v1beta/files/short', state: 'FAILED' } })
      }
      bodies.push(await new Response(init!.body).json())
      return sseTextCandidate()
    })
    const data = Buffer.from('short-clip').toString('base64')
    const send = (name?: string) => collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      messages: [{ role: 'user', content: [{ type: 'file', ...(name && { name }),
        source: { type: 'base64', mediaType: 'video/webm', data }, slice: { video: { fps: 20 } } }] }],
    })))
    await send()
    expect(bodies).toMatchObject([{ contents: [{ parts: [{ inlineData: { mimeType: 'video/webm', data }, videoMetadata: { fps: 20 } }] }] }])
    expect(await send('original.webm')).toContainEqual(expect.objectContaining({ type: 'error', code: 'media_processing_failed' }))
    expect(bodies).toHaveLength(1)
  })

  it('uploads video files via Gemini Files API resumable protocol, polls PROCESSING to ACTIVE, and caches fileUri across turns', async () => {
    const calls: Array<{ method: string; url: string; headers: Headers }> = []
    let pollCount = 0
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const req = new Request(input, init)
      calls.push({ method: req.method, url: req.url, headers: req.headers })
      if (req.url === 'https://generativelanguage.googleapis.com/upload/v1beta/files') {
        return new Response('', { status: 200, headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=up-1' } })
      }
      if (req.url.includes('upload_id=up-1')) {
        expect(req.headers.has('content-length')).toBe(false)
        expect(req.headers.get('x-goog-upload-offset')).toBe('0')
        expect(req.headers.get('x-goog-upload-command')).toBe('upload, finalize')
        return Response.json({ file: { name: 'files/vid-123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/vid-123', state: 'PROCESSING' } })
      }
      if (req.url === 'https://generativelanguage.googleapis.com/v1beta/files/vid-123') {
        pollCount += 1
        return Response.json({ name: 'files/vid-123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/vid-123', state: 'ACTIVE' })
      }
      const body = JSON.parse(await req.text()) as { contents: Array<{ parts: Array<Record<string, unknown>> }> }
      expect(body.contents[0]!.parts[1]).toEqual({
        fileData: { mimeType: 'video/mp4', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/vid-123', displayName: 'clip.mp4' },
        videoMetadata: { startOffset: '0s', endOffset: '15s' },
      })
      return sseTextCandidate('Clip analyzed.', { promptTokenCount: 50, candidatesTokenCount: 3, totalTokenCount: 53 })
    })

    const provider = generateContentFixture(googleConfig({ apiKey: 'AIza-upload-key', model: 'gemini-4-neon' }), fetchMock)
    const videoMessage = {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'Watch clip' },
        {
          type: 'file' as const,
          name: 'clip.mp4',
          source: { type: 'base64' as const, mediaType: 'video/mp4', data: Buffer.from('fake-mp4-bytes').toString('base64') },
          slice: { video: { startOffsetSeconds: 0, endOffsetSeconds: 15 } },
        },
      ],
    }
    await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ messages: [videoMessage] })))
    expect(pollCount).toBe(1)
    expect(calls.filter((call) => call.url.includes('/upload/v1beta/files'))).toHaveLength(2)
    await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ messages: [videoMessage] })))
    expect(calls.filter((call) => call.url.includes('/upload/v1beta/files'))).toHaveLength(2)
    expect(calls.filter((call) => call.url.includes(':streamGenerateContent'))).toHaveLength(2)
  })
})

describe('Google GenerateContent grounding, server-side tool replay, and HarnessCore integration', () => {
  it('supports googleSearch grounding with incremental chunks, UTF-8 byte citations, tool combination, and 400 fallback', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    const provider = generateContentFixture(googleConfig({ model: 'gemini-3.8-flash' }), async (input, init) => {
      capturedBodies.push(await readRequestJson(input, init))
      return createSseResponse([
        {
          candidates: [{
            content: { role: 'model', parts: [{ text: '你好' }] },
            groundingMetadata: {
              webSearchQueries: ['gemini search test'],
              groundingChunks: [{ web: { uri: 'https://a.example/1', title: 'A' } }],
            },
          }],
        },
        {
          candidates: [{
            finishReason: 'STOP',
            content: { role: 'model', parts: [{ text: '😀世界' }] },
            groundingMetadata: {
              groundingChunks: [{ web: { uri: 'https://b.example/2', title: 'B' } }],
              groundingSupports: [{
                segment: { partIndex: 0, startIndex: 0, endIndex: Buffer.byteLength('你好😀', 'utf8') },
                groundingChunkIndices: [0, 1],
              }],
            },
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      ])
    })

    const hostedTools = [{ capability: 'web.search' as const, profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }]
    const localTool = { name: 'local_tool', inputSchema: { type: 'object' as const, properties: {} } }
    const events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({ tools: [localTool], hostedTools })))
    expect(capturedBodies[0]!.toolConfig).toEqual({ includeServerSideToolInvocations: true })
    expect(capturedBodies[0]!.tools).toEqual([
      { functionDeclarations: [{ name: 'local_tool', parametersJsonSchema: { type: 'object', properties: {} } }] },
      { googleSearch: {} },
    ])
    const activities = events.filter((e) => e.type === 'provider_activity')
    expect(activities.at(0)?.activity.status).toBe('running')
    expect(activities.at(-1)?.activity).toMatchObject({
      status: 'completed',
      tool: 'web_search',
      query: 'gemini search test',
      sources: [{ url: 'https://a.example/1', title: 'A' }, { url: 'https://b.example/2', title: 'B' }],
    })
    const meta = events.find((e) => e.type === 'metadata')
    expect(meta?.type).toBe('metadata')
    if (meta?.type === 'metadata') {
      expect(meta.metadata.providerWebCitations).toMatchObject({
        contentLength: 6,
        citations: [
          { offset: 4, source: { url: 'https://a.example/1' } },
          { offset: 4, source: { url: 'https://b.example/2' } },
        ],
      })
    }

    // 400 unsupported search error and legacy mixed-tool rejection classify as provider_hosted_search_unsupported without emitting activity.
    for (const [model, message, withTools] of [
      ['gemini-custom', 'Google Search tool is not supported with this model.', false],
      ['gemini-2.5-flash', 'Tool use with function calling is unsupported', true],
    ] as const) {
      const failProvider = generateContentFixture(googleConfig({ model }), async () => Response.json({
        error: { code: 400, message, status: 'INVALID_ARGUMENT' },
      }, { status: 400 }))
      const errorEvents = await collectModelEvents(failProvider.harnessModel.stream(geminiPrompt({
        ...(withTools ? { tools: [localTool] } : {}),
        hostedTools,
      })))
      expect(errorEvents.some((e) => e.type === 'provider_activity')).toBe(false)
      expect(errorEvents).toEqual([
        expect.objectContaining({ type: 'error', code: 'provider_hosted_search_unsupported', message, retryable: false }),
      ])
    }
  })

  it('replays server-side toolCall/toolResponse and signature-only parts on Gemini 4 Hydrogen XHIGH', async () => {
    const capturedBodies: Record<string, unknown>[] = []
    let callCount = 0
    const provider = generateContentFixture(googleConfig({ model: 'gemini-4-hydrogen', temperature: 0.7 }), async (input, init) => {
      capturedBodies.push(await readRequestJson(input, init))
      callCount += 1
      if (callCount === 1) {
        return createSseResponse([
          {
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: 'Need package.json and Gemini docs.' },
                  { toolCall: { id: 'srv-search-1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['Gemini Grounding with Google Search'] } }, thoughtSignature: 'sig-srv-1' },
                  { toolResponse: { id: 'srv-search-1', toolType: 'GOOGLE_SEARCH_WEB', response: { status: 'OK' } } },
                  { functionCall: { id: 'fc-read-1', name: 'read', args: { path: 'package.json' } }, thoughtSignature: 'sig-fc-1' },
                ],
              },
            }],
          },
          {
            candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ thoughtSignature: 'sig-trailing-only' }] } }],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 15, thoughtsTokenCount: 25, totalTokenCount: 80 },
          },
        ])
      }
      return sseTextCandidate('All done.', { promptTokenCount: 90, candidatesTokenCount: 5, totalTokenCount: 95 })
    })

    const readTool = {
      name: 'read',
      description: 'Read workspace file',
      inputSchema: { type: 'object' as const, properties: { path: { type: 'string' as const } }, required: ['path'] },
    }
    const hostedTools = [{ capability: 'web.search' as const, profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }]
    const turn1Events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
      tools: [readTool],
      hostedTools,
      reasoning: { enabled: true, effort: 'xhigh' },
    })))
    expect(capturedBodies[0]!.toolConfig).toEqual({ includeServerSideToolInvocations: true })
    expect(capturedBodies[0]!.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true, thinkingLevel: 'XHIGH' } })
    expect(turn1Events.filter((e) => e.type === 'provider_activity').at(-1)?.activity).toMatchObject({
      status: 'completed',
      tool: 'web_search',
      query: 'Gemini Grounding with Google Search',
    })
    const emittedCall = turn1Events.find((e) => e.type === 'tool_call')
    const continuation = turn1Events.find((e) => e.type === 'provider_continuation')
    expect(emittedCall?.type).toBe('tool_call')
    expect(continuation?.type).toBe('provider_continuation')
    expect(turn1Events.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls', nextAction: 'host_tools' })

    if (emittedCall?.type === 'tool_call' && continuation?.type === 'provider_continuation') {
      const turn2Events = await collectModelEvents(provider.harnessModel.stream(geminiPrompt({
        tools: [readTool],
        hostedTools,
        reasoning: { enabled: true, effort: 'xhigh' },
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Read package.json and search docs' }] },
          { role: 'assistant', content: [], toolCalls: [emittedCall.call], providerContinuation: continuation.continuation },
          {
            role: 'tool',
            toolResult: { callId: emittedCall.call.id, toolName: 'read', status: 'completed', isError: false },
            content: [{ type: 'text', text: '{"name":"hongbaoshu","version":"0.1.0"}' }],
          },
        ],
      })))
      expect(turn2Events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
      const contents = capturedBodies[1]!.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
      expect(contents[1]).toEqual({
        role: 'model',
        parts: [
          { thought: true, text: 'Need package.json and Gemini docs.' },
          { toolCall: { id: 'srv-search-1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['Gemini Grounding with Google Search'] } }, thoughtSignature: 'sig-srv-1' },
          { toolResponse: { id: 'srv-search-1', toolType: 'GOOGLE_SEARCH_WEB', response: { status: 'OK' } } },
          { functionCall: { id: 'fc-read-1', name: 'read', args: { path: 'package.json' } }, thoughtSignature: 'sig-fc-1' },
          { thoughtSignature: 'sig-trailing-only' },
        ],
      })
      expect(contents[2]).toEqual({
        role: 'user',
        parts: [{ functionResponse: { id: 'fc-read-1', name: 'read', response: { result: '{"name":"hongbaoshu","version":"0.1.0"}' } } }],
      })
    }
  })

  it('executes a full 2-turn Gemini 4 Hydrogen session inside real HarnessCore with parallel multimodal tools, GOOGLE_SEARCH_WEB, grounded citations, durable snapshot decode, and renderer projection', async () => {
    const answerPart1 = '1. 📦 项目名称为 `hongbaoshu-workbench`，版本 `0.1.0`。\n2. 🎨 托盘图标是红白配色的枝芽造型。\n3. 🔍 '
    const citedSentence = 'Grounding with Google Search 能将模型回答锚定到实时网页事实并附带来源链接。'
    const answerPart2 = `${citedSentence}✨`
    const fullAnswer = `${answerPart1}${answerPart2}`
    const citeStartUtf8 = Buffer.byteLength(answerPart1, 'utf8')
    const citeEndUtf8 = citeStartUtf8 + Buffer.byteLength(citedSentence, 'utf8')

    const capturedBodies: Record<string, unknown>[] = []
    let requestIndex = 0
    const provider = generateContentFixture(googleConfig({ apiKey: 'AIza-e2e-test-key' }), async (input, init) => {
      capturedBodies.push(await readRequestJson(input, init))
      requestIndex += 1
      if (requestIndex === 1) {
        return createSseResponse([
          {
            responseId: 'gem4-turn-1',
            modelVersion: 'gemini-4-hydrogen',
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { thought: true, text: '先并发读取文件与图片，' },
                  { thought: true, text: '同时发起 Google 搜索。' },
                  { text: '我将并发读取工作区 package.json、查看托盘图标文件，并联网检索官方文档。' },
                ],
              },
            }],
            usageMetadata: { promptTokenCount: 120 },
          },
          {
            candidates: [{
              finishReason: 'STOP',
              content: {
                role: 'model',
                parts: [
                  { functionCall: { id: 'call_read_pkg', name: 'read', args: { path: 'package.json', limit: 25 } }, thoughtSignature: 'sig-call-read' },
                  { functionCall: { id: 'call_view_icon', name: 'view_image', args: { path: 'public/brand/hongbaoshu-tray-icon.png' } } },
                  { toolCall: { id: 'srv_search_1', toolType: 'GOOGLE_SEARCH_WEB', args: { queries: ['Google Gemini API Grounding with Google Search official docs'] } }, thoughtSignature: 'sig-srv-search-call' },
                  { toolResponse: { id: 'srv_search_1', toolType: 'GOOGLE_SEARCH_WEB', response: { status: 'OK' } }, thoughtSignature: 'sig-srv-search-resp' },
                  { thoughtSignature: 'sig-turn1-end' },
                ],
              },
            }],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 40, thoughtsTokenCount: 30, totalTokenCount: 190 },
          },
        ])
      }
      return createSseResponse([
        {
          responseId: 'gem4-turn-2',
          modelVersion: 'gemini-4-hydrogen',
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { thought: true, text: '已拿到 package.json 与 PNG 图标，' },
                { thought: true, text: '现在整合搜索结果并附上引用。' },
                { text: answerPart1 },
              ],
            },
            groundingMetadata: {
              webSearchQueries: ['Google Gemini API Grounding with Google Search official docs'],
              groundingChunks: [{ web: { uri: 'https://ai.google.dev/gemini-api/docs/google-search', title: 'Grounding with Google Search | Gemini API' } }],
            },
          }],
          usageMetadata: { promptTokenCount: 420 },
        },
        {
          candidates: [{
            finishReason: 'STOP',
            content: { role: 'model', parts: [{ text: answerPart2 }, { text: '', thoughtSignature: 'sig-turn2-end' }] },
            groundingMetadata: {
              webSearchQueries: ['Google Gemini API Grounding with Google Search official docs'],
              groundingChunks: [{ web: { uri: 'https://ai.google.dev/gemini-api/docs/google-search', title: 'Grounding with Google Search | Gemini API' } }],
              groundingSupports: [{
                segment: { partIndex: 1, startIndex: citeStartUtf8, endIndex: citeEndUtf8, text: citedSentence },
                groundingChunkIndices: [0],
              }],
              searchEntryPoint: { renderedContent: '<div>Google Search</div>' },
            },
          }],
          usageMetadata: { promptTokenCount: 420, cachedContentTokenCount: 100, candidatesTokenCount: 65, thoughtsTokenCount: 25, totalTokenCount: 510 },
        },
      ])
    })

    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
    const settlementOrder: string[] = []
    const tools: HarnessTool[] = [
      {
        name: 'read',
        description: 'Read workspace file',
        concurrency: 'parallel_safe',
        schemaValidation: 'host',
        validate: () => ({ valid: true, issues: [], truncated: false }),
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' }, limit: { type: 'integer' }, extra_options: { type: 'object', additionalProperties: true } },
          required: ['path'],
        },
        async execute() {
          await readGate
          settlementOrder.push('read')
          return { status: 'completed', content: [{ type: 'text', text: '{"name":"hongbaoshu-workbench","version":"0.1.0"}' }] }
        },
      },
      {
        name: 'view_image',
        description: 'View workspace image',
        concurrency: 'parallel_safe',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        async execute() {
          settlementOrder.push('view_image')
          releaseRead()
          return {
            status: 'completed',
            content: [
              { type: 'text', text: '{"path":"public/brand/hongbaoshu-tray-icon.png"}' },
              { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
            ],
          }
        },
      },
    ]

    const core = createHarnessCore({ model: provider.harnessModel, tools, compactor: null })
    const harnessEvents = await collectCoreEvents(core.runTurn({
      sessionId: 'e2e-gemini-4-session',
      modelId: 'gemini-4-hydrogen',
      systemPrompt: '你是 HongBaoShu 智能助手。',
      message: [{ type: 'text', text: '请读取 package.json、查看图标并搜索 Gemini Grounding 文档。' }],
      context: [{ id: 'workspace', label: 'workspace', content: [{ type: 'text', text: 'branch: feature/sample-branch' }] }],
      hostedTools: [{ capability: 'web.search', profileId: GOOGLE_HOSTED_WEB_SEARCH_PROFILE_ID }],
      reasoning: { enabled: true, effort: 'xhigh' },
    }))

    expect(settlementOrder).toEqual(['view_image', 'read'])
    expect(capturedBodies).toHaveLength(2)
    const terminalEvent = harnessEvents.at(-1)
    expect(terminalEvent?.type).toBe('turn_completed')
    if (terminalEvent?.type !== 'turn_completed') throw new Error(`Expected turn_completed, received ${terminalEvent?.type}`)
    expect(terminalEvent.outcome).toBeUndefined()

    const decodedSnapshot = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(terminalEvent.session)))
    expect(decodedSnapshot.turns).toHaveLength(1)
    expect(decodedSnapshot.turns[0]!.status).toBe('completed')

    const finalAssistant = decodedSnapshot.messages.at(-1)!
    expect(finalAssistant.role).toBe('assistant')
    expect(finalAssistant.content).toEqual([{ type: 'text', text: fullAnswer }])
    expect(finalAssistant.providerActivities).toHaveLength(1)
    expect(finalAssistant.providerActivities![0]).toMatchObject({
      tool: 'web_search',
      provider: 'google',
      protocol: 'google-generate-content',
      status: 'completed',
      query: 'Google Gemini API Grounding with Google Search official docs',
      sources: [{ url: 'https://ai.google.dev/gemini-api/docs/google-search', title: 'Grounding with Google Search | Gemini API' }],
    })

    const normalizedActivities = normalizeProviderActivities(finalAssistant.providerActivities)
    expect(normalizedActivities?.[0]?.sources).toMatchObject([{
      url: 'https://ai.google.dev/gemini-api/docs/google-search',
      title: 'Grounding with Google Search | Gemini API',
      domain: 'ai.google.dev',
      openable: true,
    }])

    const normalizedMeta = normalizeProviderMessageMetadata(finalAssistant.modelMetadata?.[0])
    expect(normalizedMeta?.providerVisitedSources).toMatchObject([{
      url: 'https://ai.google.dev/gemini-api/docs/google-search',
      title: 'Grounding with Google Search | Gemini API',
    }])
    expect(normalizedMeta?.providerWebCitations?.citations).toMatchObject([{
      offset: answerPart1.length + citedSentence.length,
      source: { url: 'https://ai.google.dev/gemini-api/docs/google-search' },
    }])

    const dbRows = projectHarnessTranscriptToHbsDbMessages('e2e-gemini-4-session', decodedSnapshot.messages)
    const rendererRows = projectHarnessCoreMessagesForRenderer(dbRows)
    const visibleFinalMessage = projectRendererHistoryMessage('e2e-gemini-4-session', rendererRows.at(-1)!)
    expect(visibleFinalMessage.content).toBe(fullAnswer)
    const visibleMeta = normalizeProviderMessageMetadata(visibleFinalMessage.meta)
    expect(visibleMeta?.providerWebCitations?.citations).toHaveLength(1)
    expect(visibleMeta?.providerWebCitations?.googleSearchSuggestions).toEqual(['<div>Google Search</div>'])
    expect(visibleMeta?.providerActivities?.[0]?.status).toBe('completed')
  })

  it('defaults whole videos on gemini-helium to mediaProcessing="AUTO" while preserving explicit STATIC or videoMetadata slices', () => {
    const call = { id: 'call-media-1', name: 'media_read', arguments: {}, argumentsJson: '{}' }
    const heliumMessages = [
      {
        role: 'user' as const,
        content: [
          {
            type: 'file' as const,
            name: 'rough-cut.mp4',
            source: { type: 'url' as const, mediaType: 'video/mp4', url: 'gs://hbs-bucket/rough-cut.mp4' },
          },
          {
            type: 'file' as const,
            name: 'fixed-window.mp4',
            source: { type: 'url' as const, mediaType: 'video/mp4', url: 'gs://hbs-bucket/fixed-window.mp4' },
            slice: { video: { startOffsetSeconds: 3, endOffsetSeconds: 12, fps: 2 } },
          },
          {
            type: 'file' as const,
            name: 'explicit-static.mp4',
            source: { type: 'url' as const, mediaType: 'video/mp4', url: 'gs://hbs-bucket/explicit-static.mp4' },
            slice: { video: { processing: 'static' as const } },
          },
        ],
      },
      { role: 'assistant' as const, content: [], toolCalls: [call] },
      {
        role: 'tool' as const,
        toolResult: { callId: call.id, toolName: 'media_read', status: 'completed' as const, isError: false },
        content: [
          { type: 'text' as const, text: '{"ok":true}' },
          {
            type: 'file' as const,
            name: 'tool-whole.mp4',
            source: { type: 'url' as const, mediaType: 'video/mp4', url: 'gs://hbs-bucket/tool-whole.mp4' },
          },
        ],
      },
    ]

    const heliumWire = createGoogleGenerateContentWireRequest(
      vertexConfig('hbs-proj', { model: 'google/gemini-helium', temperature: 0.4 }),
      geminiPrompt({
        modelId: 'google/gemini-helium',
        reasoning: { enabled: true, effort: 'minimal' },
        messages: heliumMessages,
      }),
    )
    expect(heliumWire.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'MINIMAL' },
    })
    expect(heliumWire.contents[0]!.parts).toEqual([
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/rough-cut.mp4' },
        mediaProcessing: 'AUTO',
      },
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/fixed-window.mp4' },
        videoMetadata: { startOffset: '3s', endOffset: '12s', fps: 2 },
      },
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/explicit-static.mp4' },
        mediaProcessing: 'STATIC',
      },
    ])
    expect(heliumWire.contents[2]!.parts[0]!.functionResponse?.parts).toEqual([
      {
        fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/tool-whole.mp4' },
        mediaProcessing: 'AUTO',
      },
    ])

    // Non-Helium Gemini 4 models keep whole videos unsliced unless processing is explicitly specified.
    const hydrogenWire = createGoogleGenerateContentWireRequest(
      vertexConfig('hbs-proj', { model: 'google/gemini-4-hydrogen' }),
      geminiPrompt({
        modelId: 'google/gemini-4-hydrogen',
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                name: 'rough-cut.mp4',
                source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/rough-cut.mp4' },
              },
              {
                type: 'file',
                name: 'explicit-auto.mp4',
                source: { type: 'url', mediaType: 'video/mp4', url: 'gs://hbs-bucket/explicit-auto.mp4' },
                slice: { video: { processing: 'auto' } },
              },
            ],
          },
        ],
      }),
    )
    expect(hydrogenWire.contents[0]!.parts).toEqual([
      { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/rough-cut.mp4' } },
      { fileData: { mimeType: 'video/mp4', fileUri: 'gs://hbs-bucket/explicit-auto.mp4' }, mediaProcessing: 'AUTO' },
    ])
  })
})
