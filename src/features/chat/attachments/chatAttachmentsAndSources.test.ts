// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { collectChatDeliveredArtifacts, type ChatDeliveredArtifact } from '@shared/chat/chatArtifactDelivery'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { readWebCitationsForContent, webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { buildToolCallDisplayJson, projectCoreToolResultForDisplay } from '@shared/runtime/readback/toolCallDisplay'
import { projectWebSource } from '@shared/runtime/readback/webSources'
import { collectTurnDeliveredArtifacts } from './artifactDeliveryPresentation'
import { resolveSafeChatImagePreview } from './chatImagePreview'
import { readAssistantToolImagePreview, readHistoryAttachmentsForEdit } from './historyImageReadback'
import {
  drawImageOps,
  drawImageSelection,
  fixImageCropRatio,
  hitImageOp,
  imageGauge,
  imageOpBounds,
  imageOpsInside,
  imagePinAnchorText,
  imagePinPosition,
  imageTextMeasurer,
  shiftImageOp,
  type ImageAnnotationOp,
} from './imageAnnotationOps'
import { imagePinAnnotationId } from './imagePinAnchors'
import { imagePinNumber, imagePinOwner, imagePinRowText, isImagePinQuote } from './imagePinQuotes'
import { waveformPeaks } from './MediaTimeline'
import { collectTurnWebSources, readWebToolSources } from './webSourcesProjection'
import {
  buildWorkspaceImageCacheKey,
  getCachedWorkspaceImagePreview,
  invalidateWorkspaceImagePreview,
  loadCachedWorkspaceImagePreview,
  recordWorkspaceImageDimensions,
  resetWorkspaceImagePreviewCacheForTests,
} from './workspaceImagePreviewCache'

describe('artifact delivery and safe image preview boundaries', () => {
  it('places delivered artifacts on the final reply of their turn and ignores failed or non-delivery calls', () => {
    const artifact = (index: number): ChatDeliveredArtifact => ({
      id: `artifact-${index}`,
      kind: 'md',
      name: `report-${index}.md`,
      path: `F:/project/report-${index}.md`,
      workspacePath: 'F:/project',
      byteLength: 2048,
      lineCount: 40,
      previewText: '# Report\nfirst\nsecond\nthird\nfourth\nfifth',
      revision: `revision-${index}`,
    })
    const delivery = (value: ChatDeliveredArtifact, id = value.id): ToolCall => ({
      id,
      name: 'deliver_artifact',
      status: 'completed',
      arguments: { path: value.path },
      result: JSON.stringify({ type: 'hbs.artifact_delivery', schemaVersion: 1, artifact: value }),
    })

    const first = artifact(1)
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', timestamp: 1, content: 'Make a report' },
      { id: 'tools', role: 'assistant', timestamp: 2, content: '', toolCalls: [delivery(first)] },
      { id: 'reply', role: 'assistant', timestamp: 3, content: 'Done', toolCalls: [delivery(first, 'repeat-call')] },
      { id: 'u2', role: 'user', timestamp: 4, content: 'Edit code' },
      { id: 'edit', role: 'assistant', timestamp: 5, content: JSON.stringify(first), toolCalls: [{ ...delivery(artifact(2)), name: 'file_edit' }] },
    ]
    expect([...collectTurnDeliveredArtifacts(messages)]).toEqual([['reply', [first]]])
    expect(collectChatDeliveredArtifacts([{ ...delivery(first), status: 'failed' }])).toEqual([])
  })

  it('allows self-contained raster image previews and rejects remote, file-path, SVG, or malformed inputs', () => {
    expect(resolveSafeChatImagePreview({ preview: 'data:image/png;base64,AA==' })).toBe('data:image/png;base64,AA==')
    expect(resolveSafeChatImagePreview({ mimeType: 'image/jpeg', content: 'AA==' })).toBe('data:image/jpeg;base64,AA==')
    for (const preview of [
      'https://attacker.example/track.png',
      'file:///C:/Users/example/secret.png',
      '/C:/Users/example/secret.png',
      '../outside-workspace.png',
      'data:image/svg+xml;base64,PHN2Zy8+',
      'data:text/html;base64,PGgxPmJvb208L2gxPg==',
      'data:image/png;base64,not base64',
    ]) {
      expect(resolveSafeChatImagePreview({ preview }), preview).toBeUndefined()
    }
  })
})

describe('history image readback and workspace image preview cache', () => {
  const samplePreview = 'hbs-media://preview/11111111-1111-4111-8111-111111111111'
  const readWorkspaceFile = vi.fn()

  beforeEach(() => {
    readWorkspaceFile.mockReset()
    vi.stubGlobal('window', { workbench: { readWorkspaceFile } })
  })

  afterEach(() => {
    resetWorkspaceImagePreviewCacheForTests()
    vi.unstubAllGlobals()
  })

  it('reuses history image descriptors across reverse scrolls, isolates bridge swaps, and verifies edit digests', async () => {
    const read = vi.fn(async ({ messageId }: { messageId: string }) => [{ src: messageId }])
    vi.stubGlobal('window', { workbench: { readHistoryImagePreviews: read } })
    const messages = Array.from({ length: 160 }, (_, index) => ({ sessionId: 's', messageId: String(index) }))
    await Promise.all(messages.map(readAssistantToolImagePreview))
    await Promise.all(messages.reverse().map(readAssistantToolImagePreview))
    expect(read).toHaveBeenCalledTimes(messages.length)
    vi.stubGlobal('window', { workbench: { readHistoryImagePreviews: vi.fn(async () => [{ src: 'new' }]) } })
    expect(await readAssistantToolImagePreview(messages[0]!)).toEqual({ src: 'new' })

    const original = 'YWJj'
    const pending = [{ type: 'image' as const, name: 'sent.png', imageReadbackDigest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }]
    const loadMessagePage = vi.fn().mockResolvedValue({ messages: [{ id: 'user', attachments: [{ type: 'image', name: 'sent.png', content: original }] }] })
    vi.stubGlobal('window', { workbench: { loadMessagePage } })
    expect(await readHistoryAttachmentsForEdit('s', 'user', pending)).toMatchObject([{ name: 'sent.png', content: original }])
    loadMessagePage.mockResolvedValue({ messages: [{ id: 'user', attachments: [{ type: 'image', name: 'sent.png', content: 'eHl6' }] }] })
    await expect(readHistoryAttachmentsForEdit('s', 'user', pending)).rejects.toThrow()
  })

  it('deduplicates concurrent workspace preview reads, preserves dimensions without Image allocation, and invalidates on overwrite', async () => {
    let resolveRead!: (value: unknown) => void
    readWorkspaceFile.mockImplementation(() => new Promise((resolve) => { resolveRead = resolve }))

    const key = buildWorkspaceImageCacheKey('E:\\Workspace', 'generated-images\\su.png')
    expect(getCachedWorkspaceImagePreview(key)).toBeUndefined()

    const first = loadCachedWorkspaceImagePreview({ workspacePath: 'E:/Workspace/', relativePath: './generated-images/su.png' })
    const second = loadCachedWorkspaceImagePreview({ workspacePath: 'e:\\workspace', relativePath: 'generated-images\\su.png' })
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1)
    resolveRead({ previewUrl: samplePreview, mimeType: 'image/png', byteLength: 2_301_169 })

    const [resA, resB] = await Promise.all([first, second])
    expect(resA?.src).toBe(samplePreview)
    expect(resB?.src).toBe(samplePreview)

    const image = vi.fn()
    vi.stubGlobal('Image', image)
    recordWorkspaceImageDimensions(key, 941, 1672)
    expect(getCachedWorkspaceImagePreview(key)).toMatchObject({
      src: samplePreview, byteLength: 2_301_169, mimeType: 'image/png', naturalWidth: 941, naturalHeight: 1672,
    })
    expect((await loadCachedWorkspaceImagePreview({ workspacePath: 'E:/Workspace', relativePath: 'generated-images/su.png' }))?.naturalWidth).toBe(941)
    expect(readWorkspaceFile).toHaveBeenCalledTimes(1)
    expect(image).not.toHaveBeenCalled()

    const previewV2 = 'hbs-media://preview/22222222-2222-4222-8222-222222222222'
    readWorkspaceFile.mockResolvedValueOnce({ previewUrl: previewV2, mimeType: 'image/png' })
    invalidateWorkspaceImagePreview('E:/Workspace', 'generated-images/su.png')
    expect(getCachedWorkspaceImagePreview(key)).toBeUndefined()
    expect((await loadCachedWorkspaceImagePreview({ workspacePath: 'E:/Workspace', relativePath: 'generated-images/su.png' }))?.src).toBe(previewV2)
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2)
  })
})

describe('image annotation operations and pin quotes', () => {
  const arrow: ImageAnnotationOp = { t: 'arrow', x1: 690, y1: 268, x2: 258, y2: 46, c: '#E5484D', lw: 2 }
  const mosaic: ImageAnnotationOp = { t: 'mosaic', x: 96, y: 44, w: 812, h: 32 }
  const pin: ImageAnnotationOp = { t: 'pin', x: 1000, y: 700, n: 2, txt: '这里' }

  it('scales gauge, measures bounds with optional font measurer, hits topmost op, and shifts every op kind', () => {
    expect([imageGauge(640), imageGauge(1280), imageGauge(320)]).toEqual([1, 2, 1])
    expect(imageOpBounds(arrow, 2)).toEqual({ x: 258, y: 46, w: 432, h: 222 })
    expect(imageOpBounds(pin, 2)).toEqual({ x: 982, y: 682, w: 36, h: 36 })
    expect(imageOpBounds({ t: 'mzpen', pts: [[10, 10], [30, 20]], lw: 2 }, 1)).toEqual({ x: 0, y: 0, w: 40, h: 30 })
    expect(imageOpBounds({ t: 'text', x: 5, y: 5, s: 14, txt: 'abcd', c: '#111' }, 1).w).toBeCloseTo(34.72)

    const ops = [mosaic, { ...mosaic, y: 40 }]
    expect(hitImageOp(ops, 100, 50, 1)).toBe(1)
    expect(hitImageOp(ops, 100, 500, 1)).toBe(-1)

    const cjk: ImageAnnotationOp = { t: 'text', x: 0, y: 0, s: 16, txt: '测试', c: '#111' }
    expect(imageOpBounds(cjk, 1).w).toBeCloseTo(19.84)
    expect(imageOpBounds(cjk, 1, (text, size) => text.length * size)).toEqual({ x: 0, y: 0, w: 32, h: 20 })
    expect(hitImageOp([cjk], 28, 10, 1)).toBe(-1)
    expect(hitImageOp([cjk], 28, 10, 1, (text, size) => text.length * size)).toBe(0)
    expect(imageTextMeasurer(null)('测试', 16)).toBe(0)
    expect(imageOpBounds({ ...cjk, s: 0 }, 1, () => 0).h).toBe(20)
    const fonts: string[] = []
    const measureCtx = new Proxy({} as CanvasRenderingContext2D, {
      get: (_target, key) => (key === 'measureText' ? (text: string) => ({ width: text.length * 16 }) : () => undefined),
      set: (_target, key, value) => { if (key === 'font') fonts.push(String(value)); return true },
    })
    expect(imageTextMeasurer(measureCtx)('测试', 16)).toBe(32)
    expect(fonts[0]).toContain('600 16px')

    expect(shiftImageOp(arrow, 10, -5)).toMatchObject({ x1: 700, y1: 263, x2: 268, y2: 41 })
    expect(shiftImageOp({ t: 'pen', pts: [[1, 1]], c: '#111', lw: 2 }, 2, 3)).toMatchObject({ pts: [[3, 4]] })
    expect(shiftImageOp(pin, -1, -1)).toMatchObject({ x: 999, y: 699, n: 2 })
  })

  it('constrains crop ratios, drops outside ops, renders via 2D context, and encodes pin quotes', () => {
    expect(fixImageCropRatio({ x: 0, y: 0, w: 1280, h: 800 }, '16:9', null, null, 1280, 800)).toEqual({ x: 0, y: 0, w: 1280, h: 720 })
    expect(fixImageCropRatio({ x: 1200, y: 700, w: 300, h: 300 }, '1:1', null, null, 1280, 800)).toEqual({ x: 980, y: 500, w: 300, h: 300 })
    expect(fixImageCropRatio({ x: 100, y: 100, w: 50, h: 20 }, '自由', 150, 120, 1280, 800)).toEqual({ x: 100, y: 100, w: 50, h: 20 })
    expect(imageOpsInside([arrow, mosaic, pin], { x: 0, y: 0, w: 900, h: 300 }, 2)).toEqual([arrow, mosaic])

    expect(imagePinPosition(pin, { x: 0, y: 0, w: 1280, h: 800 })).toEqual({ x: 0.78125, y: 0.875 })
    expect(imagePinAnchorText(pin, { x: 0, y: 0, w: 1280, h: 800 })).toBe('#2 · 右下 · 78%, 88%')
    expect(imagePinAnchorText({ x: 100, y: 100, n: 1 }, { x: 0, y: 0, w: 1280, h: 800 })).toBe('#1 · 左上 · 8%, 13%')

    const calls: string[] = []
    const context = new Proxy({} as CanvasRenderingContext2D, {
      get: (_target, key) => (key === 'measureText' ? () => ({ width: 20 }) : (...args: unknown[]) => { calls.push(`${String(key)}(${args.length})`) }),
      set: () => true,
    })
    drawImageOps(context, [arrow, mosaic, pin, { t: 'text', x: 1, y: 1, s: 14, txt: 'hi', c: 'accent' }], 0.5, { x: 0, y: 0, w: 1280, h: 800 }, 2, { accent: '#0055ff', accentContrast: '#fff' }, null)
    expect(calls.filter((call) => call === 'save(0)')).toHaveLength(4)
    expect(calls).toEqual(expect.arrayContaining(['fill(0)', 'clip(0)', 'strokeText(3)', 'arc(5)']))
    calls.length = 0
    drawImageSelection(context, { x: 10, y: 10, w: 20, h: 10 }, '#0055ff')
    expect(calls.filter((call) => call === 'strokeRect(4)')).toHaveLength(2)
    expect(calls.filter((call) => call === 'rect(4)')).toHaveLength(4)

    const id = imagePinAnnotationId('attachment-abc:1', 3)
    expect(id).toBe('ia-attachment-abc:1:3')
    expect(imagePinOwner(id)).toBe('attachment-abc:1')
    expect(imagePinNumber(id)).toBe(3)
    expect(imagePinOwner('note-1')).toBeUndefined()

    const quote = { text: '#1 · 左上 · 8%, 13%', annotation: { id: 'ia-a:1', note: '看这里' } }
    expect(isImagePinQuote(quote)).toBe(true)
    expect(isImagePinQuote({ ...quote, source: { workspacePath: 'F:/w', relativePath: 'a.md' } })).toBe(false)
    expect(isImagePinQuote({ text: 'plain', annotation: { id: 'ia-a:1', note: 'x' } })).toBe(false)
    expect(imagePinRowText(quote)).toBe('#1 · 左上 · 看这里')
  })
})

describe('web sources projection', () => {
  const entries = Array.from({ length: 8 }, (_, index) => ({
    sourceId: `source-${index}`, title: `Page ${index}`, url: `https://site${index}.example/page?q=reading#part`, snippet: `Useful excerpt ${index}`,
  }))
  const call = (name = 'web_search', status: ToolCall['status'] = 'completed'): ToolCall => ({
    id: 'search', name, arguments: { query: 'reading' }, status,
    result: JSON.stringify({ status: 'completed', content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'completed', capabilityName: name, data: { status: 'completed', resultCount: 8, results: entries } }) }] }),
  })
  const message = (id: string, role: ChatMessage['role'], content = ''): ChatMessage => ({ id, role, content, timestamp: 1 })
  const carrier = (id: string, attachedToMessageId?: string, standalone = false): ChatMessage => ({
    ...message(id, 'system', 'Runtime capability completed'),
    meta: {
      runtimeCapabilityExecution: {
        id, capabilityId: 'builtin:web_search', capabilityName: 'web_search', status: 'completed', ok: true,
        ...(attachedToMessageId ? { attachedToMessageId, attachmentState: 'assistant' } : standalone ? { attachmentState: 'standalone' } : {}),
        outputSummary: { toolName: 'web_search', resultCount: 8, results: entries },
      },
    },
  })

  it('reads tool search sources with limits, Core display projections, and display-channel favicons', () => {
    const limited: ToolCall = {
      id: 'limited', name: 'web_search', arguments: { query: 'reading', maxResults: 8 }, status: 'completed',
      result: JSON.stringify({ toolName: 'web_search', data: { requestedMaxResults: 8, effectiveMaxResults: 5, resultCount: 2, results: entries.slice(0, 2) } }),
    }
    expect(readWebToolSources(limited)).toMatchObject({ requestedMaxResults: 8, effectiveMaxResults: 5, resultCount: 2 })

    const presentation = projectCoreToolResultForDisplay({
      status: 'completed',
      content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'completed', data: { results: entries.map((entry) => ({ ...entry, snippet: 'x'.repeat(5000) })) } }) }],
    })
    expect(readWebToolSources({ id: 'search', name: 'web_search', arguments: { query: 'reading' }, status: 'completed', result: presentation.result })?.sources.map((source) => source.url))
      .toEqual(entries.map((entry) => entry.url))

    const icon = 'data:image/png;base64,AAAA'
    const iconEntries = [
      { sourceId: 'web-search-source:aaaa1111', title: 'A', url: 'https://a.example.com/x', snippet: 'a' },
      { sourceId: 'web-search-source:bbbb2222', title: 'B', url: 'https://b.example.com/x', snippet: 'b' },
    ]
    const displayJson = buildToolCallDisplayJson({ toolName: 'web_search', data: { results: [{ ...iconEntries[0], favicon: icon }, iconEntries[1]] } })
    expect(displayJson).toBeTruthy()
    const withIcons: ToolCall = {
      id: 'search', name: 'web_search', arguments: { query: 'reading' }, status: 'completed',
      result: JSON.stringify({ status: 'completed', content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'completed', capabilityName: 'web_search', data: { status: 'completed', resultCount: 2, results: iconEntries } }) }] }),
      displayJson,
    }
    expect((readWebToolSources(withIcons)?.sources ?? []).map((source) => source.favicon)).toEqual([icon, undefined])
    const { displayJson: _dropped, ...withoutIcons } = withIcons
    expect((readWebToolSources(withoutIcons)?.sources ?? []).every((source) => source.favicon === undefined)).toBe(true)
  })

  it('collects legacy citations, hosted consulted sources, and carrier-attributed records without inventing sources', () => {
    const content = '已完成核对。'
    const projected = entries.map(entry => projectWebSource(entry)!)
    const legacyReply = {
      ...message('legacy', 'assistant', content),
      meta: { providerWebCitations: { schemaVersion: 1, contentLength: content.length, contentFingerprint: webCitationContentFingerprint(content), citations: projected.map(source => ({ offset: 0, source })) } },
    }
    expect(collectTurnWebSources([message('user', 'user'), legacyReply]).get('legacy')).toEqual(projected)

    const hostedReply = {
      ...message('a', 'assistant', 'An opening statement.'),
      meta: {
        providerActivities: [{
          id: 'search', tool: 'web_search', provider: 'xai', protocol: 'openai-responses', status: 'completed', declared: true,
          sources: [{ url: 'https://example.com/a', title: 'Consulted only', favicon: 'https://example.com/favicon.ico' }],
        }],
      },
    }
    const hostedSources = collectTurnWebSources([message('u', 'user'), hostedReply]).get('a')
    expect(hostedSources).toMatchObject([{ url: 'https://example.com/a', title: 'Consulted only' }])
    expect(hostedSources?.[0].favicon).toBeUndefined()
    expect(readWebCitationsForContent(undefined, hostedReply.content)).toBeUndefined()

    expect(readWebToolSources(call())).toMatchObject({ query: 'reading', resultCount: 8, sources: entries.map((entry) => expect.objectContaining({ title: entry.title, url: entry.url, snippet: entry.snippet })) })
    expect(readWebToolSources(call('file_read'))).toBeUndefined()
    expect(readWebToolSources(call('web_search', 'failed'))).toBeUndefined()
    expect(collectTurnWebSources([message('user', 'user'), message('answer', 'assistant', JSON.stringify(entries))]).size).toBe(0)
    expect(projectWebSource({ title: 'Old source', url: 'https://example.com/?[redacted]' })).toMatchObject({ openable: false })

    const pagedMessages = [
      message('u1', 'user'), message('a1', 'assistant', 'First answer'),
      message('u2', 'user'), message('a2', 'assistant', 'Second answer'),
      carrier('late', 'a1'), carrier('standalone', undefined, true), carrier('outside-page', 'missing-assistant'), message('hidden-tail', 'assistant'),
    ]
    const pagedSources = collectTurnWebSources(pagedMessages, new Set(['a1', 'a2']))
    expect([...pagedSources.keys()]).toEqual(['a1'])
    expect(pagedSources.get('a1')).toHaveLength(8)
    expect(pagedSources.get('a1')?.[7].snippet).toBe('Useful excerpt 7')
  })
})

describe('MediaTimeline waveform peaks', () => {
  it('uses real multichannel peaks, including opposite phase and silence', () => {
    const audio = [new Float32Array([0, 0, 0.5, 0, 0, -0.2]), new Float32Array([0, 0, -0.5, 0, 0.75, 0])]
    expect([...waveformPeaks({ length: 6, numberOfChannels: 2, getChannelData: n => audio[n] }, 3)]).toEqual([0, 0.5, 0.75])
  })
})
