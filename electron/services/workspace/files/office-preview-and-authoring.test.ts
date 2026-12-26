// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { finished } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { build as buildElectronEntry } from 'vite-plugin-electron'
import { encode } from 'iconv-lite'
import * as XLSX from 'xlsx'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import type { WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import type { OfficeLayoutPreviewOptions } from '@shared/workspace/officeLayoutPreview'

const layoutAttachmentState = vi.hoisted(() => ({
  visible: true,
  content: Buffer.from('original attached bytes').toString('base64'),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
}).electronMock)
vi.mock('./document-runtime', async (original) => {
  const module = await original<typeof import('./document-runtime')>()
  let service: InstanceType<typeof module.DocumentRuntimeService> | undefined
  return {
    ...module,
    getDocumentRuntimeService: vi.fn(() => (
      service ??= new module.DocumentRuntimeService(
        path.dirname(path.dirname(process.env.HBS_OFFICE_RUNTIME_PYTHON!)),
        path.resolve('build/plugins/office/skills'),
        path.resolve('build/document-components'),
      )
    )),
  }
})
vi.mock('../../persistence/database/session-file-attachments', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../persistence/database/session-file-attachments')>()
  return {
    ...actual,
    readSessionFileAttachment: (session: string, source: { sessionId: string }) => {
      if (!layoutAttachmentState.visible || session !== 'session' || source.sessionId !== session) {
        throw new Error('当前会话中已没有此附件。')
      }
      return { name: '原始.docx', content: layoutAttachmentState.content }
    },
  }
})

import { buildRuntimeCommandBrokerEnvironment } from '../../tools/runtime-command/runtime-command-broker-environment'
import {
  createProductionRuntimeCommandBrokerPathResolver,
  createRuntimeCommandBrokerClient,
  RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS,
} from '../../tools/runtime-command/runtime-command-broker-client'
import type { RuntimeCommandBrokerEnvelope } from '../../tools/runtime-command/runtime-command-broker-protocol'
import { issueMainOwnedWorkspaceContext } from './workspace-filesystem-authority-composition'
import {
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { ExtensionManager } from '../../extensions/extension-manager'
import { executeSkillDiscovery } from '../../assets/skill-discovery'
import {
  openIssuedWorkbenchMediaPreview,
  resetWorkbenchMediaPreviewRegistryForTests,
} from '../media/workbench-media-preview-registry'
import { OfficeWorkbookPreview, readOfficeFilePreviewAuthorized } from './office-file-preview'
import { OfficeLayoutPreviewService } from './office-layout-preview'
import { createOfficeLayoutEngineRunner } from './office-layout-engine'
import { DocumentRuntimeService, getDocumentRuntimeService } from './document-runtime'

describe('Host Office preview readers over an authorized file descriptor', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root = ''
  let context: ToolExecutionContext
  const wordNs = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
  const archive = (entries: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, strToU8(value)]))))

  function workbook() {
    const book = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([['项目', '数值', '比例'], ['系统提示', 2140, 0.056], ['合计', 38240, 0.5]])
    sheet.C2.z = '0.0%'
    sheet.B3.f = 'SUM(B2,36100)'
    XLSX.utils.book_append_sheet(book, sheet, '预算')
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['会话'], ['Second sheet']]), '按会话')
    return book
  }

  function docx() {
    return archive({
      '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      'word/document.xml': `<w:document ${wordNs}><w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>真实标题</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold &amp; safe</w:t></w:r><w:hyperlink r:id="link"><w:r><w:t>Bad script link</w:t></w:r></w:hyperlink></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell one</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell two</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
      'word/styles.xml': `<w:styles ${wordNs}><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`,
      'word/_rels/document.xml.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="link" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/></Relationships>`,
    })
  }

  function pptx() {
    const slide = (title: string, body: string) => `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    return archive({
      'ppt/presentation.xml': '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="second"/><p:sldId id="257" r:id="first"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
      'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${packageRelationships}"><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>`,
      'ppt/slides/slide1.xml': slide('Final slide', 'Later &amp; retained'),
      'ppt/slides/slide2.xml': slide('Architecture review', '实际第一页的内容'),
      'outside-script.js': 'throw new Error("Office scripts must not execute")',
    })
  }

  const read = (file: string, options: Partial<WorkspaceOfficePreviewOptions> = {}, signal = new AbortController().signal) =>
    readOfficeFilePreviewAuthorized({ context, target: resolvePathWithinToolExecutionContext(context, file, 'read'), options: { requestId: randomUUID(), ...options }, signal })

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    root = fs.mkdtempSync(path.join(parent, 'office-preview-'))
    context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [{ id: 'office', name: 'Office', path: root, branch: 'main' }] }, { workspaceId: 'office', folderPath: root, accessMode: 'read-only', actor: 'user', persistence: 'workspace' })
  })

  afterEach(async () => {
    releaseMainWorkspaceToolExecutionContext(context)
    if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('returns exact DOCX bytes for the isolated visual renderer and preserves revision and authority checks', async () => {
    const bytes = docx()
    fs.writeFileSync(path.join(root, 'visual.docx'), bytes)
    const result = await read('visual.docx', { mode: 'docx' })
    expect(result.kind).toBe('docx')
    if (result.kind !== 'docx') throw new Error('Missing DOCX bytes')
    expect(Buffer.from(result.content, 'base64')).toEqual(bytes)
    await expect(read('visual.docx', { mode: 'docx', expectedRevision: 'stale' })).rejects.toThrow('文件已发生变化')
    fs.writeFileSync(path.join(root, 'book.xlsx'), 'not a document')
    await expect(read('book.xlsx', { mode: 'docx' })).rejects.toThrow('不是 Word')
    const target = resolvePathWithinToolExecutionContext(context, 'visual.docx', 'read')
    releaseMainWorkspaceToolExecutionContext(context)
    await expect(readOfficeFilePreviewAuthorized({ context, target, options: { requestId: randomUUID(), mode: 'docx' }, signal: new AbortController().signal })).rejects.toThrow()
  })

  it('reuses an authorized workbook across pages and copy, and rejects an outdated revision or a closed preview', async () => {
    const file = 'cached.xlsx'
    const absolute = path.join(root, file)
    const book = workbook()
    fs.writeFileSync(absolute, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
    const preview = new OfficeWorkbookPreview()
    const target = resolvePathWithinToolExecutionContext(context, file, 'read')
    const page = (options: Partial<WorkspaceOfficePreviewOptions> = {}) => readOfficeFilePreviewAuthorized({
      context, target, workbook: preview, options: { requestId: randomUUID(), ...options }, signal: new AbortController().signal,
    })
    const queries = vi.spyOn(Worker.prototype, 'postMessage')
    try {
      const first = await page()
      const second = await page({ sheetIndex: 1, mode: 'text', expectedRevision: first.revision })
      expect(second).toMatchObject({ kind: 'text', text: expect.stringContaining('Second sheet') })
      const pageWorkers = queries.mock.contexts
      expect(pageWorkers.length).toBe(2)
      expect(pageWorkers[0]).toBe(pageWorkers[1])
      book.Sheets['预算'].A1.v = 'Updated'
      fs.writeFileSync(absolute, XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
      await expect(page({ expectedRevision: first.revision })).rejects.toThrow('文件已发生变化')
      expect(await page({ mode: 'text' })).toMatchObject({ text: expect.stringContaining('Updated') })
      preview.close()
      await expect(page()).rejects.toThrow('已取消')
      releaseMainWorkspaceToolExecutionContext(context)
      await expect(page()).rejects.toThrow()
    } finally { queries.mockRestore(); preview.close() }
  })

  it('isolates cancellation between overlapping workbook reads and lets the preview continue', async () => {
    const absolute = path.join(root, 'overlap.xlsx')
    fs.writeFileSync(absolute, XLSX.write(workbook(), { type: 'buffer', bookType: 'xlsx' }) as Buffer)
    const preview = new OfficeWorkbookPreview()
    const target = resolvePathWithinToolExecutionContext(context, 'overlap.xlsx', 'read')
    const page = (signal: AbortSignal, sheetIndex: number) => readOfficeFilePreviewAuthorized({
      context, target, workbook: preview, options: { requestId: randomUUID(), sheetIndex, mode: 'text' }, signal,
    })
    const first = new AbortController(), second = new AbortController()
    try {
      const pending = page(first.signal, 0)
      const other = page(second.signal, 1)
      first.abort()
      await expect(pending).rejects.toThrow()
      expect(await other).toMatchObject({ text: expect.stringContaining('Second sheet') })
      expect(await page(second.signal, 0)).toMatchObject({ text: expect.stringContaining('项目') })
    } finally { preview.close() }
  })

  it('reads actual XLSX/XLS sheets, formatted cached values, formula text and an exact copied range without changing originals', async () => {
    for (const format of ['xlsx', 'biff8'] as const) {
      const name = format === 'xlsx' ? 'budget.xlsx' : 'budget.xls'
      const bytes = Buffer.from(XLSX.write(workbook(), { type: 'buffer', bookType: format }) as Buffer)
      fs.writeFileSync(path.join(root, name), bytes)
      const preview = await read(name)
      expect(preview.kind).toBe('sheet')
      if (preview.kind !== 'sheet') throw new Error('Expected spreadsheet')
      expect(preview.sheets.map((sheet) => sheet.name)).toEqual(['预算', '按会话'])
      expect(preview.cells.find((cell) => cell.address === 'C2')).toMatchObject({ text: '5.6%', numeric: true })
      expect(preview.cells.find((cell) => cell.address === 'B3')).toMatchObject({ text: '38240' })
      if (format === 'xlsx') expect(preview.cells.find((cell) => cell.address === 'B3')?.formula).toBe('SUM(B2,36100)')
      expect(await read(name, { sheetIndex: 1, rowOffset: 1, rowLimit: 1, columnLimit: 1 })).toMatchObject({ kind: 'sheet', rowOffset: 1, rowCount: 1, cells: [{ text: 'Second sheet' }] })
      expect(await read(name, { mode: 'text', range: { startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 } })).toMatchObject({ kind: 'text', selectionLabel: '预算!A1:B2', text: '项目\t数值\n系统提示\t2140' })
      expect(fs.readFileSync(path.join(root, name))).toEqual(bytes)
    }
    expect(fs.readdirSync(root).sort()).toEqual(['budget.xls', 'budget.xlsx'])
  })

  it('distinguishes rich spill errors from genuine VALUE errors in the grid and copied range', async () => {
    const bytes = fs.readFileSync(path.resolve('plugins/office/test/fixtures/spill-propagation-blocked.xlsx'))
    fs.writeFileSync(path.join(root, 'spill.xlsx'), bytes)
    const preview = await read('spill.xlsx')
    if (preview.kind !== 'sheet') throw new Error('Expected spreadsheet')
    for (const address of ['B1', 'E1', 'H1']) expect(preview.cells.find((cell) => cell.address === address)).toMatchObject({ text: '#SPILL!', numeric: false })
    expect(preview.cells.find((cell) => cell.address === 'J1')?.text).toBe('#VALUE!')
    const text = await read('spill.xlsx', { mode: 'text', range: { startRow: 0, endRow: 0, startColumn: 1, endColumn: 9 } })
    expect(text).toMatchObject({ kind: 'text', text: '#SPILL!\t\t\t#SPILL!\t\t\t#SPILL!\t\t#VALUE!' })
    expect(fs.readFileSync(path.join(root, 'spill.xlsx'))).toEqual(bytes)
  })

  it('reads supported macro-enabled Office packages and ODS through the existing authorized readers', async () => {
    for (const format of ['xlsm', 'ods'] as const) {
      const bytes = Buffer.from(XLSX.write(workbook(), { type: 'buffer', bookType: format }))
      const name = `budget.${format}`
      fs.writeFileSync(path.join(root, name), bytes)
      const result = await read(name)
      if (result.kind !== 'sheet') throw new Error('Expected spreadsheet')
      expect(result.sheets.map((item) => item.name)).toEqual(['预算', '按会话'])
      expect(result.cells.find((cell) => cell.address === 'B2')?.text).toBe('2140')
      expect(await read(name, { mode: 'text', range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 } })).toMatchObject({ kind: 'text', text: '系统提示\t2140' })
      expect(fs.readFileSync(path.join(root, name))).toEqual(bytes)
    }
    const wordParts = unzipSync(new Uint8Array(docx()))
    wordParts['[Content_Types].xml'] = strToU8(strFromU8(wordParts['[Content_Types].xml']).replace('application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'application/vnd.ms-word.document.macroEnabled.main+xml'))
    const word = Buffer.from(zipSync(wordParts))
    fs.writeFileSync(path.join(root, 'report.docm'), word)
    expect(await read('report.docm')).toMatchObject({ kind: 'document', text: expect.stringContaining('真实标题') })
    expect(await read('report.docm', { mode: 'docx' })).toMatchObject({ kind: 'docx', content: word.toString('base64') })
    expect(await read('report.docm', { mode: 'text' })).toMatchObject({ kind: 'text', text: expect.stringContaining('Cell one') })
    expect(fs.readFileSync(path.join(root, 'report.docm'))).toEqual(word)
    const presentationParts = unzipSync(new Uint8Array(pptx()))
    presentationParts['[Content_Types].xml'] = strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"/></Types>')
    presentationParts['_rels/.rels'] = strToU8(`<Relationships xmlns="${packageRelationships}"><Relationship Id="root" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
    const presentation = Buffer.from(zipSync(presentationParts))
    fs.writeFileSync(path.join(root, 'slides.pptm'), presentation)
    expect(await read('slides.pptm')).toMatchObject({ kind: 'slides', slides: [{ title: 'Architecture review' }, { title: 'Final slide' }] })
    expect(await read('slides.pptm', { mode: 'text' })).toMatchObject({ kind: 'text', text: expect.stringContaining('实际第一页的内容') })
    expect(fs.readFileSync(path.join(root, 'slides.pptm'))).toEqual(presentation)
  })

  it('returns DOCX semantic blocks and PPTX pages in actual presentation order without active document content', async () => {
    fs.writeFileSync(path.join(root, 'source.docx'), docx())
    fs.writeFileSync(path.join(root, 'slides.pptx'), pptx())
    const document = await read('source.docx')
    expect(document.kind).toBe('document')
    if (document.kind !== 'document') throw new Error('Expected document')
    expect(document.nodes[0]).toMatchObject({ type: 'element', tag: 'h2', children: [{ type: 'text', text: '真实标题' }] })
    expect(document.text).toContain('Bold & safe')
    expect(document.text).toContain('Cell one')
    expect(JSON.stringify(document.nodes)).not.toContain('javascript:')
    expect(await read('slides.pptx')).toMatchObject({ kind: 'slides', aspectRatio: 16 / 9, slides: [{ index: 0, title: 'Architecture review', paragraphs: ['Architecture review', '实际第一页的内容'] }, { index: 1, title: 'Final slide', paragraphs: ['Final slide', 'Later & retained'] }] })
    expect(fs.readdirSync(root).sort()).toEqual(['slides.pptx', 'source.docx'])
  })

  it('marks only authored DOCX image descriptions in copied text while preserving preview images and warnings', async () => {
    for (const { alt, extension, contentType, missing } of [
      { alt: 'Revenue doubled to 2 million', extension: 'emf', contentType: 'image/x-emf', missing: false },
      { alt: 'Embedded image (image/x-emf)', extension: 'emf', contentType: 'image/x-emf', missing: false },
      { alt: '', extension: 'emf', contentType: 'image/x-emf', missing: false },
      { alt: 'Missing chart description', extension: 'png', contentType: 'image/png', missing: true },
      { alt: 'Growth & loss: "25%"', extension: 'png', contentType: 'image/png', missing: false },
      { alt: '', extension: 'png', contentType: 'image/png', missing: false },
      { alt: '   ', extension: 'png', contentType: 'image/png', missing: false },
    ]) {
      const parts = unzipSync(new Uint8Array(docx()))
      const encodedAlt = alt.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
      const drawing = `<w:p><w:r><w:t>Before image </w:t></w:r><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:docPr id="1" name="Chart" descr="${encodedAlt}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="image"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r><w:r><w:t> after image</w:t></w:r></w:p>`
      parts['word/document.xml'] = strToU8(strFromU8(parts['word/document.xml']).replace('</w:body>', drawing + '</w:body>'))
      parts['word/_rels/document.xml.rels'] = strToU8(strFromU8(parts['word/_rels/document.xml.rels']).replace('</Relationships>', `<Relationship Id="image" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.${extension}"/></Relationships>`))
      parts['[Content_Types].xml'] = strToU8(strFromU8(parts['[Content_Types].xml']).replace('</Types>', `<Default Extension="${extension}" ContentType="${contentType}"/></Types>`))
      if (!missing) parts[`word/media/image.${extension}`] = extension === 'png'
        ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=', 'base64')
        : strToU8('Unsupported image bytes remain in the source document')
      const bytes = Buffer.from(zipSync(parts))
      fs.writeFileSync(path.join(root, 'image.docx'), bytes)
      const document = await read('image.docx')
      if (document.kind !== 'document') throw new Error('Expected document')
      const nodeJson = JSON.stringify(document.nodes)
      if (alt.trim()) expect(nodeJson).toContain(JSON.stringify(alt).slice(1, -1))
      if (missing || extension !== 'png') expect(document.warnings.some((warning) => warning.trim())).toBe(true)
      if (!missing && extension !== 'png') expect(document.warnings.join('\n')).toContain(contentType)
      if (!missing && extension === 'png') expect(nodeJson).toContain('data:image/png;base64,')
      const marker = alt.trim() ? `[Image description: ${alt}]` : ''
      expect(document.text).toContain(`Before image ${marker} after image`)
      expect(await read('image.docx', { mode: 'text' })).toMatchObject({ kind: 'text', text: document.text })
      if (!alt.trim()) expect(document.text).not.toContain('Image description:')
      expect(nodeJson).not.toContain('data-hbs-source-alt')
      expect(fs.readFileSync(path.join(root, 'image.docx'))).toEqual(bytes)
    }
  }, 20_000)

  it('keeps PPTX soft line breaks, title paragraph boundaries and field text in reading order', async () => {
    const parts = unzipSync(new Uint8Array(pptx()))
    parts['ppt/slides/slide2.xml'] = strToU8(strFromU8(parts['ppt/slides/slide2.xml'])
      .replace('<a:t>Architecture review</a:t>', '<a:t>Architecture</a:t></a:r><a:br/><a:r><a:t>review</a:t>')
      .replace('<a:t>实际第一页的内容</a:t>', '<a:t>alpha</a:t></a:r><a:br/><a:fld id="field" type="slidenum"><a:t>1</a:t></a:fld><a:r><a:t> beta</a:t>')
      .replace('</a:p></p:txBody></p:sp><p:sp>', '</a:p><a:p><a:r><a:t>Subtitle</a:t></a:r></a:p></p:txBody></p:sp><p:sp>'))
    const bytes = Buffer.from(zipSync(parts))
    fs.writeFileSync(path.join(root, 'breaks.pptx'), bytes)
    expect(await read('breaks.pptx')).toMatchObject({ kind: 'slides', slides: [
      { title: 'Architecture\nreview\nSubtitle', paragraphs: ['Architecture\nreview', 'Subtitle', 'alpha\n1 beta'] },
      { title: 'Final slide' },
    ] })
    expect(await read('breaks.pptx', { mode: 'text' })).toMatchObject({ kind: 'text', text: expect.stringContaining('alpha\n1 beta') })
    expect(fs.readFileSync(path.join(root, 'breaks.pptx'))).toEqual(bytes)
  })

  it('parses quoted CSV newlines and tab-separated files as spreadsheet cells without rewriting their bytes', async () => {
    const csv = Buffer.from('项目,说明,金额\r\nA,"第一行\n第二行,含逗号",125\r\nB,"双引号""原文",250\r\n', 'utf8')
    const tsv = Buffer.from('项目\t金额\nA, B\t125\nB\t250\n', 'utf8')
    fs.writeFileSync(path.join(root, 'source.csv'), csv)
    fs.writeFileSync(path.join(root, 'source.tsv'), tsv)
    const preview = await read('source.csv')
    expect(preview).toMatchObject({ kind: 'sheet', rowCount: 3, columnCount: 3 })
    if (preview.kind !== 'sheet') throw new Error('Expected CSV cells')
    expect(preview.cells.find((cell) => cell.address === 'B2')?.text).toBe('第一行\n第二行,含逗号')
    expect(preview.cells.find((cell) => cell.address === 'B3')?.text).toBe('双引号"原文')
    const tsvPreview = await read('source.tsv')
    expect(tsvPreview).toMatchObject({ kind: 'sheet', rowCount: 3, columnCount: 2 })
    if (tsvPreview.kind !== 'sheet') throw new Error('Expected TSV cells')
    expect(tsvPreview.cells.find((cell) => cell.address === 'A2')?.text).toBe('A, B')
    expect(await read('source.tsv', { mode: 'text' })).toMatchObject({ kind: 'text', text: '项目\t金额\nA, B\t125\nB\t250' })
    expect(fs.readFileSync(path.join(root, 'source.csv'))).toEqual(csv)
    expect(fs.readFileSync(path.join(root, 'source.tsv'))).toEqual(tsv)
  })

  it('uses the shared full-input decoder for non-UTF8 CSV/TSV and retains quoted cells and copied ranges', async () => {
    const csv = 'project,notes,amount\r\n项目,"第一行\n第二行,𠀀",125\r\n'
    const tsv = 'project\tnotes\tamount\r\n项目\t"第一行\n第二行,𠀀"\t125\r\n'
    const variants = [
      { name: 'gb18030.csv', bytes: encode(csv, 'gb18030') },
      { name: 'gb18030.tsv', bytes: encode(tsv, 'gb18030') },
      { name: 'utf8-bom.csv', bytes: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csv)]) },
      { name: 'utf16-le.csv', bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, 'utf16le')]) },
      { name: 'utf16-be.tsv', bytes: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(tsv, 'utf16le').swap16()]) },
      { name: 'utf16-no-bom.csv', bytes: Buffer.from(csv, 'utf16le') },
    ]
    for (const { name, bytes } of variants) {
      fs.writeFileSync(path.join(root, name), bytes)
      const preview = await read(name, { rowOffset: 1, rowLimit: 1 })
      expect(preview).toMatchObject({ kind: 'sheet', rowCount: 1, columnCount: 3 })
      if (preview.kind !== 'sheet') throw new Error('Expected decoded cells')
      expect(preview.cells.map(cell => cell.text)).toEqual(['项目', '第一行\n第二行,𠀀', '125'])
      expect(await read(name, { mode: 'text', range: { startRow: 1, endRow: 1, startColumn: 0, endColumn: 2 }, expectedRevision: preview.revision })).toMatchObject({ kind: 'text', text: '项目\t"第一行\n第二行,𠀀"\t125' })
      expect(fs.readFileSync(path.join(root, name))).toEqual(bytes)
    }
  })

  it('validates the complete large CSV and retains non-UTF8 data after a long ASCII prefix', async () => {
    const leadingRows = 7000
    const prefix = 'name,value\n' + `ascii-${'x'.repeat(800)},1\n`.repeat(leadingRows)
    const bytes = Buffer.concat([Buffer.from(prefix), encode('末行𠀀,2\n', 'gb18030')])
    fs.writeFileSync(path.join(root, 'late-encoding.csv'), bytes)
    const tail = await read('late-encoding.csv', { rowOffset: leadingRows + 1, rowLimit: 1 })
    expect(tail).toMatchObject({ kind: 'sheet', rowOffset: leadingRows + 1, sheets: [{ rowCount: leadingRows + 2 }], cells: [{ address: `A${leadingRows + 2}`, text: '末行𠀀' }, { address: `B${leadingRows + 2}`, text: '2' }] })
    expect(fs.readFileSync(path.join(root, 'late-encoding.csv'))).toEqual(bytes)
  }, 15_000)

  it('rejects malformed BOM text and binary CSV instead of silently changing their encoding', async () => {
    for (const [name, bytes] of [
      ['malformed.csv', Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0x28])],
      ['binary.tsv', Buffer.from([0, 0, 0, 0, 1, 2, 3, 4])],
    ] as const) {
      fs.writeFileSync(path.join(root, name), bytes)
      await expect(read(name)).rejects.toThrow('无法识别表格文本编码')
      expect(fs.readFileSync(path.join(root, name))).toEqual(bytes)
    }
  })

  it('keeps the authorized CSV descriptor open until worker termination settles on cancellation', async () => {
    const file = path.join(root, 'cancel.csv')
    fs.writeFileSync(file, 'name,value\nitem,1\n')
    const open = fs.openSync
    const terminate = Worker.prototype.terminate
    let descriptor: number | undefined
    let stopped = false, settled = false
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const opened = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      const result = open(target, flags, mode)
      if (target === file) descriptor = result
      return result
    })
    const terminated = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (this: Worker) {
      return terminate.call(this).then(async code => { stopped = true; await gate; return code })
    })
    const controller = new AbortController()
    const pending = read('cancel.csv', {}, controller.signal)
    const observed = pending.then(() => { settled = true }, () => { settled = true })
    try {
      controller.abort()
      await vi.waitFor(() => expect(stopped).toBe(true))
      expect(descriptor).toBeDefined()
      expect(fs.fstatSync(descriptor!).isFile()).toBe(true)
      expect(settled).toBe(false)
      finish()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      await observed
      expect(() => fs.fstatSync(descriptor!)).toThrow()
    } finally {
      finish(); await observed
      opened.mockRestore(); terminated.mockRestore()
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('name,value\nitem,1\n')
  })

  it('rejects a CSV result when its pathname is rebound or its read authority is revoked while the worker owns the descriptor', async () => {
    const file = path.join(root, 'changing.csv')
    fs.writeFileSync(file, 'name,value\noriginal,1\n')
    const changed = read('changing.csv')
    fs.renameSync(file, path.join(root, 'original.csv'))
    fs.writeFileSync(file, 'name,value\nreplacement,2\n')
    await expect(changed).rejects.toThrow(/changed/)
    const current = await read('changing.csv')
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    await expect(read('changing.csv', { expectedRevision: current.revision })).rejects.toThrow('文件已发生变化')
    const revoked = read('changing.csv')
    releaseMainWorkspaceToolExecutionContext(context)
    await expect(revoked).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('name,value\nreplacement,2\n')
  })

  it('reads a valid workbook above the old 5 MiB text-preview budget and rejects an outdated selection revision', async () => {
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(Array.from({ length: 210 }, (_, index) => [`${index}: ${'x'.repeat(30000)}`])), 'Large')
    const bytes = Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: false }))
    expect(bytes.length).toBeGreaterThan(5 * 1024 * 1024)
    const file = path.join(root, 'large.xlsx')
    fs.writeFileSync(file, bytes)
    const preview = await read('large.xlsx', { rowOffset: 200, rowLimit: 1, columnLimit: 1 })
    expect(preview).toMatchObject({ kind: 'sheet', rowOffset: 200, rowCount: 1, sheets: [{ rowCount: 210, columnCount: 1 }] })
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    await expect(read('large.xlsx', { mode: 'text', expectedRevision: preview.revision })).rejects.toThrow('文件已发生变化')
  })

  it('reads presentation parts with exporter-chosen XML prefixes and slide filenames', async () => {
    const entries = Object.fromEntries(Object.entries(unzipSync(new Uint8Array(pptx()))).map(([name, bytes]) => {
      let xml = strFromU8(bytes).replaceAll('slides/slide2.xml', 'slides/opening.xml')
      for (const [before, after] of [['p', 'deck'], ['a', 'draw'], ['r', 'rel']]) {
        xml = xml.replaceAll(`xmlns:${before}=`, `xmlns:${after}=`).replaceAll(`<${before}:`, `<${after}:`).replaceAll(`</${before}:`, `</${after}:`).replaceAll(` ${before}:id=`, ` ${after}:id=`)
      }
      return [name.replace('slide2.xml', 'opening.xml'), xml]
    }))
    fs.writeFileSync(path.join(root, 'exported.pptx'), archive(entries))
    expect(await read('exported.pptx')).toMatchObject({ kind: 'slides', slides: [{ index: 0, title: 'Architecture review', paragraphs: ['Architecture review', '实际第一页的内容'] }, { index: 1, title: 'Final slide' }] })
  })

  it('cancels a live parser and refuses results when the pinned file or read authority changed', async () => {
    const file = path.join(root, 'budget.xlsx')
    fs.writeFileSync(file, XLSX.write(workbook(), { type: 'buffer', bookType: 'xlsx' }))
    const controller = new AbortController()
    const cancelled = read('budget.xlsx', {}, controller.signal)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const changed = read('budget.xlsx')
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    await expect(changed).rejects.toThrow(/changed/)
    const revoked = read('budget.xlsx')
    releaseMainWorkspaceToolExecutionContext(context)
    await expect(revoked).rejects.toThrow()
  })

  it('runs the production-bundled worker with application-installed parser modules', async () => {
    const entryPath = path.join(root, 'office-entry.ts')
    const runnerPath = path.join(root, 'run-office.cjs')
    const bookPath = path.join(root, 'budget.xlsx')
    fs.writeFileSync(bookPath, XLSX.write(workbook(), { type: 'buffer', bookType: 'xlsx' }))
    fs.writeFileSync(entryPath, `
import { Worker } from 'node:worker_threads'
import fs from 'node:fs'
import workerSource from ${JSON.stringify(path.resolve('electron/services/workspace/files/office-preview-worker.cjs').replaceAll('\\', '/') + '?raw')}
import decoderSource from ${JSON.stringify(path.resolve('electron/services/workspace/files/workspace-text-decoder.cjs').replaceAll('\\', '/') + '?raw')}
import { resolveOfficePreviewDependencies } from ${JSON.stringify(path.resolve('electron/services/workspace/files/office-preview-dependencies.cjs').replaceAll('\\', '/'))}
export async function preview(file) {
  const descriptor = fs.openSync(file, 'r')
  const source = 'module.exports = ((module) => {\\n' + decoderSource + '\\nreturn module.exports\\n})({ exports: {} });\\n' + workerSource
  const worker = new Worker(source, { eval: true, workerData: { descriptor, kind: 'sheet', options: {}, modules: resolveOfficePreviewDependencies(), ...(file.endsWith('.csv') ? { delimiter: ',' } : {}) } })
  try { return await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); worker.once('exit', (code) => reject(new Error('Worker exit: ' + code))) }) }
  finally { await worker.terminate(); fs.closeSync(descriptor) }
}
`)
    await buildElectronEntry({ entry: entryPath, vite: { logLevel: 'error', build: { outDir: path.join(root, 'bundle'), lib: { entry: entryPath, formats: ['cjs'], fileName: () => 'reader.cjs' }, minify: true } } })
    fs.writeFileSync(runnerPath, "require('./bundle/reader.cjs').preview(process.argv[2]).then((result) => process.stdout.write(JSON.stringify(result)), (error) => { process.stderr.write(String(error)); process.exitCode = 1 })")
    const output = execFileSync(process.execPath, [runnerPath, bookPath], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    expect(JSON.parse(output)).toMatchObject({ ok: true, data: { kind: 'sheet', sheets: [{ name: '预算' }, { name: '按会话' }], cells: expect.arrayContaining([{ row: 1, column: 2, address: 'C2', text: '5.6%', numeric: true }]) } })
    const csvPath = path.join(root, 'encoded.csv')
    fs.writeFileSync(csvPath, encode('项目,金额\n𠀀,125\n', 'gb18030'))
    const csvOutput = execFileSync(process.execPath, [runnerPath, csvPath], { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    expect(JSON.parse(csvOutput)).toMatchObject({ ok: true, data: { kind: 'sheet', rowCount: 2, columnCount: 2, cells: expect.arrayContaining([{ row: 1, column: 0, address: 'A2', text: '𠀀', numeric: false }]) } })
  }, 15_000)
})

describe('Office layout preview service', () => {
  const parent = path.resolve('.tmp/test-artifacts')
  let root: string
  let context: ToolExecutionContext
  let service: OfficeLayoutPreviewService
  const render = vi.fn<(source: string, output: string, signal: AbortSignal) => Promise<void>>()
  const runner = {
    resolve: vi.fn(async () => ({ engine: { id: 'collabora' as const, name: 'Collabora Office', available: true, version: 'test' }, fingerprint: 'fixed-test-engine', render })),
  }
  const options = (extra: Partial<OfficeLayoutPreviewOptions> = {}): OfficeLayoutPreviewOptions => ({ requestId: randomUUID(), ...extra })
  const read = (file = 'report.docx', extra: Partial<OfficeLayoutPreviewOptions> = {}, signal = new AbortController().signal, owner = service) => owner.workspace({
    context, target: resolvePathWithinToolExecutionContext(context, file, 'read'), options: options(extra), signal,
  })
  const pdf = async (url: string) => {
    const opened = (await openIssuedWorkbenchMediaPreview(url))!
    expect(opened?.mimeType).toBe('application/pdf')
    try { return fs.readFileSync(opened.descriptor, 'utf8') } finally { fs.closeSync(opened.descriptor) }
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true }); root = fs.mkdtempSync(path.join(parent, 'office-layout-'))
    context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [{ id: 'layout', name: 'Office', path: root, branch: 'main' }] }, { workspaceId: 'layout', folderPath: root, accessMode: 'read-only', actor: 'user', persistence: 'workspace' })
    fs.writeFileSync(path.join(root, 'report.docx'), 'version one')
    render.mockReset().mockImplementation(async (input, output) => { fs.writeFileSync(output, `%PDF-1.7\n${fs.readFileSync(input, 'utf8')}`) })
    runner.resolve.mockClear()
    service = new OfficeLayoutPreviewService(path.join(root, 'cache'), runner)
    layoutAttachmentState.visible = true
  })

  afterEach(async () => {
    releaseMainWorkspaceToolExecutionContext(context); resetWorkbenchMediaPreviewRegistryForTests()
    if (path.dirname(root) === parent) await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('identifies the platform renderer and invalidates previews when its profile changes', async () => {
    const windows = process.platform === 'win32'
    const profile = windows ? 'collabora-profile.xcu' : 'libreoffice-profile.xcu'
    for (const file of ['office.py', 'office_renderer.py', profile, 'docx_validation.py', 'document_files.py', 'chart_preview.py', 'workbook_ooxml.py']) {
      fs.writeFileSync(path.join(root, file), file)
    }
    const runtime = new DocumentRuntimeService(root, root, root)
    vi.spyOn(runtime, 'prepare').mockResolvedValue({
      status: 'ready', root, python: 'test', pythonVersion: 'test', helpersDirectory: root, reused: true,
    })
    vi.spyOn(runtime, 'prepareRenderer').mockResolvedValue({
      status: 'ready', root, executable: 'test', version: 'test-version', fingerprint: 'test-id',
    })
    const layout = createOfficeLayoutEngineRunner()
    vi.mocked(getDocumentRuntimeService).mockReturnValueOnce(runtime)
    const first = await layout.resolve('word')
    expect(first.engine).toEqual({
      id: windows ? 'collabora' : 'libreoffice', name: windows ? 'Collabora Office' : 'LibreOffice',
      available: true, version: 'test-version',
    })
    fs.writeFileSync(path.join(root, profile), 'changed')
    vi.mocked(getDocumentRuntimeService).mockReturnValueOnce(runtime)
    const second = await layout.resolve('word')
    expect(second.fingerprint).not.toBe(first.fingerprint)
    fs.writeFileSync(path.join(root, 'chart_preview.py'), 'changed')
    vi.mocked(getDocumentRuntimeService).mockReturnValueOnce(runtime)
    expect((await layout.resolve('word')).fingerprint).not.toBe(second.fingerprint)
  })

  it('reuses source-hashed PDF caches after reopen and owner restart, while changed files and explicit refresh produce current pages', async () => {
    const first = await read()
    expect(await pdf(first.previewUrl)).toContain('version one')
    expect((await read()).cached).toBe(true)
    expect((await read('report.docx', {}, undefined, new OfficeLayoutPreviewService(path.join(root, 'cache'), runner))).cached).toBe(true)
    expect(render).toHaveBeenCalledTimes(1)
    fs.writeFileSync(path.join(root, 'report.docx'), 'version two')
    const changed = await read()
    expect(changed.sourceHash).not.toBe(first.sourceHash)
    expect(await pdf(changed.previewUrl)).toContain('version two')
    expect(await pdf(first.previewUrl)).toContain('version one')
    expect((await read('report.docx', { refresh: true })).cached).toBe(false)
    expect(render).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(path.join(root, 'report.docx'), 'utf8')).toBe('version two')
    for (const [input] of render.mock.calls) expect(fs.existsSync(input)).toBe(false)
  })

  it('cancels an unobserved conversion and can render the source again when reopened', async () => {
    render.mockImplementationOnce((_input, _output, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const controller = new AbortController()
    const first = read('report.docx', {}, controller.signal)
    const cancelled = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    controller.abort(); await cancelled
    expect(render.mock.calls[0]?.[2].aborted).toBe(true)
    expect(await pdf((await read()).previewUrl)).toContain('version one')
    expect(render).toHaveBeenCalledTimes(2)
  })

  it('renders an independent document of the same format while another conversion is pending', async () => {
    let finish!: () => void
    render.mockImplementationOnce((_input, output) => new Promise(resolve => { finish = () => { fs.writeFileSync(output, '%PDF-1.7\nfirst'); resolve() } }))
    const first = read()
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    fs.writeFileSync(path.join(root, 'next.docx'), 'other document')
    expect(await pdf((await read('next.docx')).previewUrl)).toContain('other document')
    finish(); await first
    await read()
    expect(render).toHaveBeenCalledTimes(2)
  })

  it('returns the generated PDF even when the optional disk cache index cannot be written', async () => {
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('cache index denied'))
    try {
      expect(await pdf((await read()).previewUrl)).toContain('version one')
      expect((await read()).cached).toBe(true)
      expect(render).toHaveBeenCalledTimes(1)
    } finally { rename.mockRestore() }
  })

  it('never publishes stale pages when the source changes while conversion is in progress', async () => {
    let finish!: () => void
    render.mockImplementationOnce((_input, output) => new Promise(resolve => { finish = () => { fs.writeFileSync(output, '%PDF-1.7\nold'); resolve() } }))
    const pending = read()
    const stale = expect(pending).rejects.toThrow('文件已发生变化')
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1))
    fs.writeFileSync(path.join(root, 'report.docx'), 'edited while rendering')
    finish(); await stale
    expect(await pdf((await read()).previewUrl)).toContain('edited while rendering')
  })

  it('retains original attachments and revalidates current history even when a rendered PDF is cached', async () => {
    const source = { sessionId: 'session', messageId: 'message', attachmentIndex: 0 }
    const first = await service.attachment(source, options(), new AbortController().signal)
    expect(await pdf(first.previewUrl)).toContain('original attached bytes')
    expect(layoutAttachmentState.content).toBe(Buffer.from('original attached bytes').toString('base64'))
    layoutAttachmentState.visible = false
    await expect(service.attachment(source, options(), new AbortController().signal)).rejects.toThrow('已没有此附件')
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('does not inherit source access from its cache and keeps engine failures retryable without caching false success', async () => {
    render.mockRejectedValueOnce(new Error('Collabora Office 转换失败，原文件未修改。'))
    await expect(read()).rejects.toThrow('转换失败')
    expect((await read()).cached).toBe(false)
    const target = resolvePathWithinToolExecutionContext(context, 'report.docx', 'read')
    releaseMainWorkspaceToolExecutionContext(context)
    await expect(service.workspace({ context, target, options: options(), signal: new AbortController().signal })).rejects.toThrow()
    expect(render).toHaveBeenCalledTimes(2)
  })
})

describe('Office authoring and layout acceptance smoke suites', () => {
  const python = process.env.HBS_OFFICE_RUNTIME_PYTHON
  const enabledAuthoring = process.platform === 'win32' && Boolean(python) && process.env.HBS_OFFICE_AUTHORING_SMOKE === '1'
  const enabledLayout = process.platform === 'win32' && process.env.HBS_OFFICE_LAYOUT_SMOKE === '1' && Boolean(python)
  const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

  function createDocumentAcceptanceRunner(root: string, workspace: string, initialPython: string) {
    const paths = createProductionRuntimeCommandBrokerPathResolver({ isPackaged: false, moduleDir: path.resolve('electron/services'), localAppData: root })
    const client = createRuntimeCommandBrokerClient({ paths: { ...paths, resolveWorkerPath: () => path.resolve(`build/runtime-command-broker/win32-${process.arch}/hbs-runtime-command-broker.exe`) }, responseTimeoutMs: 5000 })
    const observations: unknown[] = []
    let runtimePython = initialPython
    const run = async (argv: string[], expectedExit = 0, executablePath = runtimePython) => {
      const id = randomUUID()
      const attachment = await client.start({ commandId: `runtime-command-office-${id}`, executionId: `runtime-execution-${id}`,
        leaseToken: randomBytes(32).toString('base64'), leaseEpoch: 1, executablePath, targetExecutablePath: executablePath, argv, cwd: workspace,
        env: buildRuntimeCommandBrokerEnvironment({ targetAccess: 'explicit-full-access', sourceEnv: process.env, executablePath, workspaceRoot: workspace, controlledPath: [path.dirname(executablePath), path.join(process.env.SystemRoot!, 'System32')].join(';'), platform: 'win32' }),
        foregroundTimeoutMs: 180000, backgroundLeaseMs: 180000, hardSafetyTimeoutMs: 180000,
        deadlineAtMs: Date.now() + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS, maxOutputBytes: 2 * 1024 * 1024,
      })
      const stdout: Buffer[] = [], stderr: Buffer[] = []
      attachment.stdout.on('data', (data: Buffer) => stdout.push(Buffer.from(data)))
      attachment.stderr.on('data', (data: Buffer) => stderr.push(Buffer.from(data)))
      try {
        const terminal = await new Promise<Extract<RuntimeCommandBrokerEnvelope, { type: 'terminal' }>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Document acceptance command timed out')), 190000)
          const settle = (value: unknown) => {
            if (value && typeof value === 'object' && 'type' in value && value.type === 'terminal') { clearTimeout(timer); resolve(value as Extract<RuntimeCommandBrokerEnvelope, { type: 'terminal' }>) }
          }
          attachment.on('terminal', settle)
          attachment.on('error', error => { clearTimeout(timer); reject(error) })
          settle(attachment.terminalFact)
        })
        await Promise.all([finished(attachment.stdout, { cleanup: true }), finished(attachment.stderr, { cleanup: true })])
        const result = { executablePath, argv, exitCode: terminal.exitCode, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
        observations.push(result)
        expect(result.exitCode, JSON.stringify(result)).toBe(expectedExit)
        return JSON.parse(result.stdout.trim())
      } finally { attachment.shutdownOwner() }
    }
    return { client, observations, run, setPython: (value: string) => { runtimePython = value }, getPython: () => runtimePython }
  }

  it.skipIf(!enabledAuthoring)('renders mixed Chinese and Latin runs with separate language settings without splitting words or numbers', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'office-mixed-language-'))
    const runner = createDocumentAcceptanceRunner(root, root, python!)
    let passed = false
    try {
      const builder = path.join(root, 'build.py')
      fs.writeFileSync(builder, `import json
from docx import Document
from docx.shared import Inches, Pt
from docx.oxml import OxmlElement
from docx.oxml.ns import qn

document = Document()
document.sections[0].page_width = Inches(6)
document.sections[0].left_margin = document.sections[0].right_margin = Inches(0.75)
document.styles['Normal'].font.name = 'Arial'
document.styles['Normal'].font.size = Pt(11)
text = '中文阅读测试：GitHub 显示 28,597 星；Node 版本要求为 22.12.0，继续阅读。'
for indent in range(0, 80, 10):
    paragraph = document.add_paragraph()
    paragraph.paragraph_format.right_indent = Pt(indent)
    run = paragraph.add_run(text)
    rpr = run._element.get_or_add_rPr()
    rpr.get_or_add_rFonts().set(qn('w:eastAsia'), 'Microsoft YaHei')
    lang = OxmlElement('w:lang')
    lang.set(qn('w:val'), 'en-US')
    lang.set(qn('w:eastAsia'), 'zh-CN')
    rpr.append(lang)
document.save('mixed.docx')
print(json.dumps({'paragraphs': [p.text for p in Document('mixed.docx').paragraphs]}, ensure_ascii=False))
`, 'utf8')
      const authored = await runner.run(['-X', 'utf8', builder])
      const source = path.join(root, 'mixed.docx'), before = fs.readFileSync(source)
      expect(authored.paragraphs).toHaveLength(8)
      const helper = path.resolve('plugins/office/runtime/office.py')
      const inspected = await runner.run(['-X', 'utf8', helper, 'inspect', source])
      expect(inspected.paragraphs).toEqual(authored.paragraphs)
      const rendered = await runner.run(['-X', 'utf8', helper, 'render', source])
      const text = rendered.pages.map((page: { text: string }) => page.text).join('\n')
      for (const token of ['Node', '28,597', '22.12.0']) expect(text.split(token).length - 1, text).toBe(8)
      expect(fs.readFileSync(source)).toEqual(before)
      expect(rendered.pages.every((page: { image: string }) => fs.statSync(page.image).size > 1000)).toBe(true)
      passed = true
    } finally {
      runner.client.shutdownOwner()
      if (passed && process.env.HBS_KEEP_TEST_ARTIFACTS !== '1' && path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
      else console.info(`Mixed-language acceptance artifacts: ${root}`)
    }
  }, 60000)

  it.skipIf(!enabledAuthoring)('authors, edits, recalculates and renders Office files through the real HBS command broker', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'office-authoring-'))
    const workspace = path.join(root, 'workspace 文档')
    fs.mkdirSync(workspace)
    const runner = createDocumentAcceptanceRunner(root, workspace, python!)
    const { client, observations, run } = runner
    const context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [{ id: 'office-acceptance', name: 'Office acceptance', path: workspace, branch: 'main' }] }, { workspaceId: 'office-acceptance', folderPath: workspace, accessMode: 'read-only', actor: 'user', persistence: 'workspace' })
    let passed = false
    try {
      const manager = new ExtensionManager(path.join(root, 'extensions'))
      await manager.installDirectory(path.resolve('build/plugins/office'))
      const skills = await manager.listSkillAssets()
      expect(skills.errors).toEqual([])
      const wordSkill = skills.assets.find(entry => entry.asset.id.endsWith(':word'))!
      const scripts = path.join(path.dirname(wordSkill.manifestPath), 'scripts')
      const helper = path.join(scripts, 'office.py')

      const kit = await run(['-B', '-X', 'utf8', path.resolve('plugins/office/test/kit_test.py'), '--scripts', scripts])
      expect(kit).toMatchObject({ passed: true, skipped: 0 })
      expect(kit.tests).toBeGreaterThan(0)
      await run([path.resolve('plugins/office/test/authoring-fixture.py'), workspace])
      const batch = await run(['-B', '-X', 'utf8', '-c', `
import sys, json
sys.path.insert(0, sys.argv[1])
import hbs_artifact as art
doc = art.open('source.docx')
edited = doc.edit([dict(paragraph=3, old='Draft', new='Approved')], output='updated.docx')
deck = art.open('source.pptx')
slide = deck.find('Quarterly review')[0]
after = deck.edit([dict(slide=slide['slide'], shape=slide['shape'], old='Quarterly', new='Annual')], output='updated.pptx')
book = art.open('source.xlsx')
totals = book.simulate({'base': [], 'more': [dict(sheet='Budget', cell='B2', value=15)]}, [('Budget','D4')])
area = book.render_range('Budget','A2:D3')
print(json.dumps(dict(
    body=edited.paragraphs([3])[0]['text'], wordPage=edited.locate('Approved')[0]['page'],
    pages=deck.compare_layout(after)['changed'], cached=after.render_shape(1, slide['shape'])['reusedPdf'],
    totals=totals, printText=[item['text'] for item in area['pages']],
)))
`, scripts])
      expect(batch).toMatchObject({
        body: 'Result: Approved', wordPage: 1, pages: [1], cached: true,
        totals: { base: { status: 'success', values: { "'Budget'!D4": 80 } }, more: { status: 'success', values: { "'Budget'!D4": 90 } } },
      })
      expect(batch.printText.join(' ')).toContain('60')
      expect(batch.printText.join(' ')).not.toContain('Revenue')
      const original = fs.readFileSync(path.join(workspace, 'budget.xlsx'))
      const recalc = await run([helper, 'recalc', path.join(workspace, 'budget.xlsx'), '--output', path.join(workspace, 'budget-calculated.xlsx')])
      expect(recalc).toMatchObject({ committed: true, status: 'success', audit: { errors: [], formulaCount: 3 } })
      expect(recalc.audit.formulas.find((cell: { address: string }) => cell.address === "'Budget'!D4")).toMatchObject({ value: 90 })
      expect(fs.readFileSync(path.join(workspace, 'budget.xlsx'))).toEqual(original)
      const stale = await run([helper, 'recalc', path.join(workspace, 'stale-formulas.xlsx'), '--output', path.join(workspace, 'fresh-formulas.xlsx')])
      expect(stale).toMatchObject({ committed: true, status: 'success' })
      expect(stale.audit.formulas.map((cell: { value: unknown }) => cell.value)).toEqual([13, 5])
      const dynamicSource = path.join(workspace, 'dynamic-inputs.xlsx')
      const dynamicOriginal = fs.readFileSync(dynamicSource)
      let input = dynamicSource
      for (const count of [5, 2]) {
        const changes = path.join(workspace, `dynamic-${count}-changes.json`)
        fs.writeFileSync(changes, JSON.stringify([{ sheet: 'Dynamic', cell: 'A1', value: count }]))
        const edited = path.join(workspace, `dynamic-${count}-edited.xlsx`)
        const calculated = path.join(workspace, `dynamic-${count}-calculated.xlsx`)
        expect(await run([helper, 'edit-inputs', input, '--changes', changes, '--output', edited])).toMatchObject({ status: 'edited', requiresRecalculation: true })
        const result = await run([helper, 'recalc', edited, '--output', calculated])
        expect(result).toMatchObject({ committed: true, status: 'success', audit: {
          dynamicArrays: expect.arrayContaining([expect.objectContaining({ cell: 'B1', range: `B1:B${count}` })]),
          formulas: expect.arrayContaining([expect.objectContaining({ address: "'Dynamic'!D1", value: count * (count + 1) / 2 }), expect.objectContaining({ address: "'Dynamic'!D2", value: count })]),
        } })
        const values = await run(['-c', 'import json,sys; from openpyxl import load_workbook; b=load_workbook(sys.argv[1],data_only=True); print(json.dumps([[b.active.cell(r,c).value for r in range(1,7)] for c in (2,6)])); b.close()', calculated])
        const sequence = Array.from({ length: 6 }, (_, index) => index < count ? index + 1 : null)
        expect(values).toEqual([sequence, sequence.map(value => value === null ? null : value * 2)])
        input = calculated
      }
      expect(fs.readFileSync(dynamicSource)).toEqual(dynamicOriginal)
      const errors = await run([helper, 'recalc', path.join(workspace, 'errors.xlsx'), '--output', path.join(workspace, 'should-not-commit.xlsx')], 2)
      expect(errors).toMatchObject({ committed: false, status: 'errors_found' })
      expect(fs.existsSync(path.join(workspace, 'should-not-commit.xlsx'))).toBe(false)
      for (const [file, minimumPages] of [['report.docx', 1], ['budget-calculated.xlsx', 1], ['slides.pptx', 3]] as const) {
        const preview = await readOfficeFilePreviewAuthorized({ context, target: resolvePathWithinToolExecutionContext(context, file, 'read'), options: { requestId: randomUUID() }, signal: new AbortController().signal })
        expect(preview.revision).toBeTruthy()
        const rendered = await run([helper, 'render', path.join(workspace, file), '--output-dir', path.join(workspace, 'previews')])
        expect(rendered.pages.length).toBeGreaterThanOrEqual(minimumPages)
        for (const page of rendered.pages) expect(fs.statSync(page.image).size).toBeGreaterThan(1000)
        observations.push({ file, preview, rendered })
      }
      expect(fs.existsSync(path.join(scripts, '__pycache__'))).toBe(false)
      passed = true
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
      client.shutdownOwner()
      fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed, engine: 'collabora', python: runner.getPython(), observations }, null, 2))
      if (passed && process.env.HBS_KEEP_TEST_ARTIFACTS !== '1' && path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
      else console.info(`Office acceptance artifacts: ${root}`)
    }
  }, 240000)

  it.skipIf(process.platform !== 'win32' || !python)('discovers the installed PDF skill and authors, reads, renders and OCRs PDFs through the real HBS broker', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'pdf-authoring-'))
    const workspace = path.join(root, 'workspace PDF 文档')
    fs.mkdirSync(workspace)
    const runner = createDocumentAcceptanceRunner(root, workspace, python!)
    const { run, observations } = runner
    let passed = false
    try {
      const manager = new ExtensionManager(path.join(root, 'extensions'))
      await manager.installDirectory(path.resolve('build/plugins/office'))
      const inventory = { roots: { profileRoot: root, workspaceRoot: null }, ...await manager.listSkillAssets() }
      expect(inventory.errors).toEqual([])
      const pdfSkill = inventory.assets.find(entry => entry.asset.id.endsWith(':pdf'))!
      const read = executeSkillDiscovery(inventory, 'skills_read', { id: pdfSkill.asset.id, scope: pdfSkill.scope })
      if (!('baseDirectory' in read) || !read.baseDirectory) throw new Error('Missing installed PDF resource directory')
      const scripts = path.join(read.baseDirectory, 'scripts')
      const helper = path.join(scripts, 'pdf.py')

      const dependencies = await run([helper, 'doctor'])
      expect(dependencies.ocr).toMatchObject({ available: true, languages: expect.arrayContaining(['en-US', 'zh-Hans-CN']) })
      await run([path.resolve('plugins/office/test/pdf-fixture.py'), workspace, dependencies.font])
      const source = path.join(workspace, 'source 中文.pdf')
      const original = fs.readFileSync(source)
      const inspected = await run([helper, 'inspect', source])
      expect(inspected.pageCount).toBe(2)
      expect(inspected.pages[0].text).toContain('鸿宝书')
      expect((await run([helper, 'inspect', path.join(workspace, 'merged.pdf')])).pageCount).toBe(3)
      expect((await run([helper, 'inspect', path.join(workspace, 'selected-page.pdf')])).pages[0].text).toContain('SECOND PAGE')
      const form = await run([helper, 'inspect', path.join(workspace, 'filled-form.pdf')])
      expect(form.forms).toMatchObject({ warnings: [], fields: { name: { value: 'HBS Verified' }, approved: { value: '/Yes' } } })
      expect(form.forms.widgets.every((widget: { canonical: boolean; hasAppearance: boolean }) => widget.canonical && widget.hasAppearance)).toBe(true)
      await run([helper, 'inspect', path.join(workspace, 'encrypted.pdf')], 1)
      expect(await run([helper, 'inspect', path.join(workspace, 'encrypted.pdf'), '--password-file', path.join(workspace, 'password.txt')])).toMatchObject({ encrypted: true, pageCount: 2 })
      for (const file of ['source 中文.pdf', 'filled-form.pdf', 'selected-page.pdf']) {
        const rendered = await run([helper, 'render', path.join(workspace, file), '--output-dir', path.join(workspace, 'previews')])
        expect(rendered.visualReview).toBe('pending')
        for (const page of rendered.pages) expect(fs.statSync(page.image).size).toBeGreaterThan(1000)
      }
      const scan = path.join(workspace, 'scan.pdf')
      const scanBytes = fs.readFileSync(scan)
      expect((await run([helper, 'inspect', scan])).pages[0].text.trim()).toBe('')
      for (const language of ['zh-Hans-CN', 'en-US']) {
        const ocr = await run([helper, 'ocr', scan, '--output-dir', path.join(workspace, 'ocr'), '--language', language])
        expect(ocr.ocr.language).toBe(language)
        expect(ocr.text.replace(/\s/gu, '')).toContain(language === 'zh-Hans-CN' ? '鸿宝书PDF验证' : 'TOTAL90')
        expect(ocr.ocr.pages[0].lines.some((line: { words: unknown[] }) => line.words.length > 0)).toBe(true)
      }
      const missing = await run([helper, 'ocr', scan, '--output-dir', path.join(workspace, 'missing-language'), '--language', 'zz-ZZ'], 1)
      expect(missing).toMatchObject({ status: 'failed', error: expect.stringContaining('language is unavailable') })
      expect(fs.readFileSync(source)).toEqual(original)
      expect(fs.readFileSync(scan)).toEqual(scanBytes)
      passed = true
    } finally {
      runner.client.shutdownOwner()
      fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed, python: runner.getPython(), observations }, null, 2))
      if (passed && process.env.HBS_KEEP_TEST_ARTIFACTS !== '1' && path.dirname(root) === parent) fs.rmSync(root, { recursive: true, force: true })
      else console.info(`PDF acceptance artifacts: ${root}`)
    }
  }, 240000)

  it.skipIf(!enabledLayout)('renders actual Word, Excel and PowerPoint through the Host with cache, changes, cancel/reopen and occupied Office applications', async () => {
    const parent = path.resolve('.tmp/test-artifacts/office-layout-preview-20261016')
    fs.mkdirSync(parent, { recursive: true })
    const root = fs.mkdtempSync(path.join(parent, 'acceptance-')), workspace = path.join(root, '工作区')
    fs.mkdirSync(workspace)
    execFileSync(python!, ['-X', 'utf8', path.resolve('plugins/office/test/authoring-fixture.py'), workspace], { windowsHide: true })
    if (process.env.HBS_OFFICE_LAYOUT_WORD_SOURCE) fs.copyFileSync(process.env.HBS_OFFICE_LAYOUT_WORD_SOURCE, path.join(workspace, 'report.docx'))
    const context = issueMainOwnedWorkspaceContext({ loadWorkspaces: () => [{ id: 'layout-real', name: 'Office', path: workspace, branch: 'main' }] }, { workspaceId: 'layout-real', folderPath: workspace, accessMode: 'read-only', actor: 'user', persistence: 'workspace' })
    const runner = createOfficeLayoutEngineRunner()
    const render = vi.fn(async (source: string, output: string, actual: () => Promise<void>) => actual())
    const service = new OfficeLayoutPreviewService(path.join(root, 'cache'), {
      resolve: async (kind) => { const resolved = await runner.resolve(kind); return { ...resolved, render: (source, output, signal) => render(source, output, () => resolved.render(source, output, signal)) } },
    })
    const read = (file: string, refresh = false, signal = new AbortController().signal) => service.workspace({ context, target: resolvePathWithinToolExecutionContext(context, file, 'read'), options: { requestId: randomUUID(), refresh }, signal })
    const observations: unknown[] = []
    let passed = false
    try {
      for (const [file, kind] of [['report.docx', 'word'], ['budget.xlsx', 'excel'], ['slides.pptx', 'powerpoint']] as const) {
        const source = path.join(workspace, file), before = digest(source)
        const first = await read(file)
        expect(first.engine).toMatchObject({ id: 'collabora', name: 'Collabora Office' })
        const opened = (await openIssuedWorkbenchMediaPreview(first.previewUrl))!
        expect(opened?.mimeType).toBe('application/pdf')
        fs.closeSync(opened.descriptor)
        const initialPdf = opened.absolutePath
        expect(digest(source)).toBe(before)
        expect((await read(file)).cached).toBe(true)
        execFileSync(python!, ['-X', 'utf8', '-c',
          kind === 'word' ? 'from docx import Document; import sys; d=Document(sys.argv[1]); d.add_paragraph("Layout refresh marker v2"); d.save(sys.argv[1])'
            : kind === 'excel' ? 'from openpyxl import load_workbook; import sys; d=load_workbook(sys.argv[1]); d.active["A2"]="Refresh marker v2"; d.save(sys.argv[1])'
              : 'from pptx import Presentation; import sys; d=Presentation(sys.argv[1]); d.slides[0].shapes.title.text="Layout refresh marker v2"; d.save(sys.argv[1])', source], { windowsHide: true })
        const revised = digest(source), updated = await read(file)
        expect(updated.cached).toBe(false); expect(updated.sourceHash).not.toBe(first.sourceHash)
        const updatedPdf = (await openIssuedWorkbenchMediaPreview(updated.previewUrl))!
        fs.closeSync(updatedPdf.descriptor)
        const text = execFileSync(python!, ['-X', 'utf8', '-c', 'import pypdf,sys; print("\\n".join(p.extract_text() for p in pypdf.PdfReader(sys.argv[1]).pages))', updatedPdf.absolutePath], { windowsHide: true, encoding: 'utf8' })
        expect(text.toLowerCase()).toContain('refresh marker v2')
        const calls = render.mock.calls.length, controller = new AbortController()
        const pending = read(file, true, controller.signal)
        const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => expect(render.mock.calls.length).toBe(calls + 1), { timeout: 15_000 })
        controller.abort(); await cancelled
        await read(file)
        expect(render.mock.calls.length).toBe(calls + 1)
        expect(digest(source)).toBe(revised)

        for (const empty of [false, true]) {
          const hold = path.join(root, `existing-${kind}-${empty ? 'empty' : 'document'}`); fs.mkdirSync(hold)
          const powershell = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
          const holder = new Promise<void>((resolve, reject) => {
            execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('plugins/office/test/hold-office-document.ps1'), '-Kind', kind, '-StateDirectory', hold, ...(empty ? ['-Empty'] : [])], { windowsHide: true }, error => error ? reject(error) : resolve())
          })
          void holder.catch(() => undefined)
          let occupied: unknown
          try {
            await vi.waitFor(() => { if (fs.existsSync(path.join(hold, 'error.txt'))) throw new Error(fs.readFileSync(path.join(hold, 'error.txt'), 'utf8')); expect(fs.existsSync(path.join(hold, 'ready.json'))).toBe(true) }, { timeout: 15_000 })
            const beforeWindow = JSON.parse(fs.readFileSync(path.join(hold, 'ready.json'), 'utf8'))
            occupied = { status: 'rendered', result: await read(file, true) }
            fs.writeFileSync(path.join(hold, 'inspect'), '')
            await vi.waitFor(() => expect(fs.existsSync(path.join(hold, 'after.json'))).toBe(true))
            const afterWindow = JSON.parse(fs.readFileSync(path.join(hold, 'after.json'), 'utf8'))
            expect(afterWindow).toEqual(beforeWindow)
            observations.push({ file, kind, emptyWindow: empty, first, updated, originalPreserved: digest(source) === revised, initialPdf, updatedPdf: updatedPdf.absolutePath, text, cancellationJoined: true, occupied, beforeWindow, afterWindow })
          } finally { fs.writeFileSync(path.join(hold, 'release'), ''); await holder }
          expect((await read(file, true)).previewUrl).toBeTruthy()
        }
      }
      passed = true
    } finally {
      releaseMainWorkspaceToolExecutionContext(context)
      fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({ passed, observations }, null, 2))
      console.info(`Office layout acceptance: ${root}`)
    }
  }, 420_000)
})
