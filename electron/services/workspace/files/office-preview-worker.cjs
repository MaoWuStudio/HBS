// SPDX-License-Identifier: MPL-2.0
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')
const { decodeWorkspaceText } = module.exports

const options = workerData.options
function readInput() {
  if (workerData.buffer === undefined) return fs.readFileSync(workerData.descriptor)
  const bytes = workerData.buffer
  delete workerData.buffer
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function openWorkbook() {
  const buffer = readInput()
  // Only a newly opened workbook reads the pinned descriptor. Reused pages
  // retain these verified bytes' parsed content in the same worker.
  if (workerData.expectedSha256) {
    const digest = require('node:crypto').createHash('sha256').update(buffer).digest('hex')
    if ('sha256:' + digest !== workerData.expectedSha256) throw new Error('chat_attachment_original_unavailable')
  }
  const sourceText = workerData.delimiter === undefined ? undefined : decodeWorkspaceText(buffer)?.content
  if (workerData.delimiter !== undefined && sourceText === undefined) throw new Error('无法识别表格文本编码；原文件已保留。')
  const XLSX = require(workerData.modules.xlsx)
  const workbook = XLSX.read(sourceText ?? buffer, { type: sourceText === undefined ? 'buffer' : 'string', ...(workerData.delimiter ? { FS: workerData.delimiter } : {}), dense: true, cellFormula: true, cellText: true, cellNF: true, bookVBA: false, bookFiles: true })
  const sheets = workbook.SheetNames.map((name, index) => {
    const reference = workbook.Sheets[name]['!ref']
    const range = reference ? XLSX.utils.decode_range(reference) : null
    return { index, name, rowCount: range ? range.e.r + 1 : 0, columnCount: range ? range.e.c + 1 : 0 }
  })
  const preparedSheets = new Set()
  return (options) => readSheetPage(workbook, sheets, preparedSheets, options)
}

function readSheetPage(workbook, sheets, preparedSheets, options) {
  const XLSX = require(workerData.modules.xlsx)
  const sheetIndex = options.sheetIndex ?? 0
  const info = sheets[sheetIndex]
  if (!info) throw new Error('The requested worksheet does not exist.')
  const sheet = workbook.Sheets[info.name]
  if (!preparedSheets.has(sheetIndex)) {
    for (const address of sheetSpillErrors(workbook, info.name)) {
      const position = XLSX.utils.decode_cell(address)
      const cell = sheet['!data']?.[position.r]?.[position.c] ?? sheet[address]
      if (cell?.t === 'e') cell.w = '#SPILL!'
    }
    preparedSheets.add(sheetIndex)
  }
  if (options.mode === 'text') {
    const range = options.range ? { s: { r: options.range.startRow, c: options.range.startColumn }, e: { r: options.range.endRow, c: options.range.endColumn } } : undefined
    const reference = range ? XLSX.utils.encode_range(range) : sheet['!ref']
    const view = range ? { ...sheet, '!ref': reference } : sheet
    return { kind: 'text', text: XLSX.utils.sheet_to_csv(view, { FS: '\t', RS: '\n', blankrows: true }), selectionLabel: reference ? `${info.name}!${reference}` : info.name }
  }
  const rowOffset = options.rowOffset ?? 0
  const columnOffset = options.columnOffset ?? 0
  const rowCount = Math.max(0, Math.min(options.rowLimit ?? 100, info.rowCount - rowOffset))
  const columnCount = Math.max(0, Math.min(options.columnLimit ?? 20, info.columnCount - columnOffset))
  const cells = []
  for (let row = rowOffset; row < rowOffset + rowCount; row += 1) {
    for (let column = columnOffset; column < columnOffset + columnCount; column += 1) {
      const address = XLSX.utils.encode_cell({ r: row, c: column })
      const cell = sheet['!data']?.[row]?.[column] ?? sheet[address]
      if (!cell) continue
      const text = cell.v === undefined && typeof cell.f === 'string' ? `=${cell.f}` : XLSX.utils.format_cell(cell)
      cells.push({ row, column, address, text, numeric: cell.t === 'n', ...(typeof cell.f === 'string' ? { formula: cell.f } : {}) })
    }
  }
  return { kind: 'sheet', sheets, sheetIndex, rowOffset, columnOffset, rowCount, columnCount, cells }
}

function xmlParser() {
  const { XMLParser } = require(workerData.modules.xml)
  return new XMLParser({ preserveOrder: true, ignoreAttributes: false, parseTagValue: false, trimValues: false, processEntities: false })
}

function decodeText(value) {
  return String(value ?? '').replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (entity) => {
    const named = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': '\u00a0' }
    if (named[entity]) return named[entity]
    const number = entity[2].toLowerCase() === 'x' ? parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1))
    return Number.isInteger(number) && number >= 0 && number <= 0x10ffff ? String.fromCodePoint(number) : entity
  })
}

function safeUrl(value) {
  try { const url = new URL(decodeText(value)); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined } catch { return undefined }
}

const documentTags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em', 'u', 's', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'br', 'hr', 'blockquote', 'span', 'sub', 'sup', 'img', 'a'])
const imagePattern = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,[a-z0-9+/]+={0,2}$/i

function htmlNodes(entries) {
  const nodes = []
  for (const entry of entries ?? []) {
    if (entry['#text'] !== undefined) { nodes.push({ type: 'text', text: decodeText(entry['#text']) }); continue }
    for (const [tag, children] of Object.entries(entry)) {
      if (tag === ':@' || tag.startsWith('?')) continue
      const nested = htmlNodes(Array.isArray(children) ? children : [])
      if (!documentTags.has(tag)) { nodes.push(...nested); continue }
      const attributes = entry[':@'] ?? {}
      const href = tag === 'a' ? safeUrl(attributes['@_href']) : undefined
      const src = tag === 'img' && imagePattern.test(attributes['@_src'] ?? '') ? attributes['@_src'] : undefined
      const alt = tag === 'img' ? decodeText(attributes['@_alt'] ?? 'Embedded image') : undefined
      const sourceAlt = tag === 'img' && attributes['@_data-hbs-source-alt'] === 'true'
      const columnSpan = Number(attributes['@_colspan'])
      const rowSpan = Number(attributes['@_rowspan'])
      nodes.push({ type: 'element', tag, children: nested, ...(href ? { href } : {}), ...(src ? { src } : {}), ...(alt ? { alt } : {}), ...(sourceAlt ? { sourceAlt: true } : {}), ...(Number.isSafeInteger(columnSpan) && columnSpan > 1 ? { columnSpan } : {}), ...(Number.isSafeInteger(rowSpan) && rowSpan > 1 ? { rowSpan } : {}) })
    }
  }
  return nodes
}

function nodeText(nodes) {
  return nodes.map((node) => {
    if (node.type === 'text') return node.text
    if (node.tag === 'img') return node.sourceAlt ? `[Image description: ${node.alt}]` : ''
    if (node.tag === 'tr') return `${node.children.map((cell) => cell.type === 'text' ? cell.text : nodeText(cell.children).trimEnd()).join('\t')}\n`
    return `${nodeText(node.children)}${['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br'].includes(node.tag) ? '\n' : ''}`
  }).join('')
}

async function readDocument() {
  const buffer = readInput()
  const mammoth = require(workerData.modules.mammoth)
  const imageWarnings = []
  const converted = await mammoth.convertToHtml({ buffer }, {
    externalFileAccess: false,
    styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => p:fresh", "p[style-name='标题'] => h1:fresh", "p[style-name='副标题'] => p:fresh"],
    convertImage: mammoth.images.imgElement(async (image) => {
      // Keep authored descriptions distinct from HBS placeholders while projecting text.
      const sourceAlt = image.altText?.trim() ? { 'data-hbs-source-alt': 'true' } : {}
      if (!/^image\/(?:png|jpeg|gif|webp|bmp)$/i.test(image.contentType)) {
        imageWarnings.push(`Embedded image type ${image.contentType} cannot be displayed inline.`)
        return { ...sourceAlt, src: '', alt: image.altText || `Embedded image (${image.contentType})` }
      }
      try { return { ...sourceAlt, src: `data:${image.contentType};base64,${await image.read('base64')}` } } catch (error) {
        imageWarnings.push(error.message)
        return { ...sourceAlt, src: '', alt: image.altText || 'Embedded image unavailable' }
      }
    }),
  })
  const parsed = xmlParser().parse(`<root>${converted.value}</root>`)
  const nodes = htmlNodes(parsed[0]?.root ?? [])
  const text = nodeText(nodes).trimEnd()
  return options.mode === 'text' ? { kind: 'text', text } : { kind: 'document', nodes, text, warnings: [...converted.messages.map((message) => message.message), ...imageWarnings] }
}

function collectElements(entries, tag) {
  const found = []
  for (const entry of entries ?? []) for (const [key, value] of Object.entries(entry)) {
    if (key.split(':').at(-1) === tag) found.push({ children: value, attributes: entry[':@'] ?? {} })
    if (Array.isArray(value)) found.push(...collectElements(value, tag))
  }
  return found
}

function sheetSpillErrors(workbook, sheetName) {
  if (!workbook.files?.['xl/workbook.xml']) return []
  const { strFromU8 } = require(workerData.modules.zip)
  const parse = (part) => {
    const content = workbook.files[part]?.content
    return content === undefined ? [] : xmlParser().parse(typeof content === 'string' ? content : strFromU8(content))
  }
  const relationships = collectElements(parse('xl/_rels/workbook.xml.rels'), 'Relationship').filter((item) => item.attributes['@_TargetMode'] !== 'External')
  const partFor = (relationship) => {
    const target = relationship?.attributes['@_Target']
    return typeof target === 'string' ? target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join('xl', target)) : ''
  }
  const relationshipFor = (kind) => relationships.find((item) => item.attributes['@_Type']?.endsWith(`/${kind}`))
  const metadataPart = partFor(relationshipFor('sheetMetadata'))
  const valuesPart = partFor(relationshipFor('rdRichValue'))
  const structuresPart = partFor(relationshipFor('rdRichValueStructure'))
  if (!metadataPart || !valuesPart || !structuresPart) return []
  const metadata = parse(metadataPart)
  const types = collectElements(metadata, 'metadataType')
  const future = collectElements(metadata, 'futureMetadata').find((item) => item.attributes['@_name'] === 'XLRICHVALUE')
  const futureBlocks = collectElements(future?.children, 'bk')
  const valueBlocks = collectElements(collectElements(metadata, 'valueMetadata')[0]?.children, 'bk')
  const values = collectElements(parse(valuesPart), 'rv')
  const structures = collectElements(parse(structuresPart), 's')
  const index = (value, offset = 0) => typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= offset ? Number(value) - offset : -1
  const spillIndices = new Set()
  for (let position = 0; position < valueBlocks.length; position += 1) {
    const references = collectElements(valueBlocks[position].children, 'rc')
    if (references.length !== 1) continue
    const reference = references[0].attributes
    if (types[index(reference['@_t'], 1)]?.attributes['@_name'] !== 'XLRICHVALUE') continue
    const richReferences = collectElements(futureBlocks[index(reference['@_v'])]?.children, 'rvb')
    if (richReferences.length !== 1) continue
    const value = values[index(richReferences[0].attributes['@_i'])]
    const structure = structures[index(value?.attributes['@_s'])]
    if (structure?.attributes['@_t'] !== '_error') continue
    const keys = collectElements(structure.children, 'k')
    const data = collectElements(value.children, 'v')
    const errorKey = keys.findIndex((key) => key.attributes['@_n'] === 'errorType' && key.attributes['@_t'] === 'i')
    if (keys.length !== data.length || errorKey < 0) continue
    const errorType = (data[errorKey].children ?? []).map((item) => item['#text'] ?? '').join('').trim()
    if (errorType === '8') spillIndices.add(String(position + 1))
  }
  if (!spillIndices.size) return []
  const sheet = collectElements(parse('xl/workbook.xml'), 'sheet').find((item) => decodeText(item.attributes['@_name']) === sheetName)
  const relationshipId = Object.entries(sheet?.attributes ?? {}).find(([name]) => name.startsWith('@_') && name.endsWith(':id'))?.[1]
  const sheetPart = partFor(relationships.find((item) => item.attributes['@_Id'] === relationshipId))
  return collectElements(parse(sheetPart), 'c').filter((cell) => {
    if (cell.attributes['@_t'] !== 'e' || !spillIndices.has(cell.attributes['@_vm'])) return false
    const cache = collectElements(cell.children, 'v')[0]
    return ['#VALUE!', '#SPILL!'].includes((cache?.children ?? []).map((item) => item['#text'] ?? '').join(''))
  }).map((cell) => cell.attributes['@_r']).filter((address) => typeof address === 'string' && /^[A-Z]+[1-9]\d*$/.test(address))
}

function elementTexts(entries) {
  const texts = []
  for (const entry of entries ?? []) for (const [name, children] of Object.entries(entry)) {
    const tag = name.split(':').at(-1)
    if (tag === 't') texts.push((children ?? []).map((child) => decodeText(child['#text'] ?? '')).join(''))
    else if (tag === 'br') texts.push('\n')
    else if (Array.isArray(children)) texts.push(...elementTexts(children))
  }
  return texts
}

function readSlides() {
  const buffer = readInput()
  const { unzipSync, strFromU8 } = require(workerData.modules.zip)
  const files = unzipSync(new Uint8Array(buffer), { filter: (file) => /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/[^/]+\.xml)$/.test(file.name) })
  const parse = (name) => {
    if (!files[name]) throw new Error(`Presentation part is missing: ${name}`)
    return xmlParser().parse(strFromU8(files[name]))
  }
  const presentation = parse('ppt/presentation.xml')
  const relationships = collectElements(parse('ppt/_rels/presentation.xml.rels'), 'Relationship')
  const targetById = new Map(relationships.filter((entry) => entry.attributes['@_TargetMode'] !== 'External').map((entry) => [entry.attributes['@_Id'], entry.attributes['@_Target']]))
  const ids = collectElements(presentation, 'sldId')
  const slides = ids.map((entry, index) => {
    const relationshipId = Object.entries(entry.attributes).find(([name]) => name.startsWith('@_') && name.endsWith(':id'))?.[1]
    const target = targetById.get(relationshipId)
    if (typeof target !== 'string') throw new Error('Presentation slide relationship is missing.')
    const part = target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join('ppt', target))
    const slide = parse(part)
    const paragraphs = collectElements(slide, 'p').map((paragraph) => elementTexts(paragraph.children).join('')).filter((text) => text.trim())
    const titleShape = collectElements(slide, 'sp').find((shape) => collectElements(shape.children, 'ph').some((placeholder) => ['title', 'ctrTitle'].includes(placeholder.attributes['@_type'])))
    const title = (titleShape ? collectElements(titleShape.children, 'p').map((paragraph) => elementTexts(paragraph.children).join('')).join('\n') : '') || paragraphs[0] || `Slide ${index + 1}`
    return { index, title, paragraphs }
  })
  const size = collectElements(presentation, 'sldSz')[0]?.attributes
  const width = Number(size?.['@_cx'])
  const height = Number(size?.['@_cy'])
  const aspectRatio = width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 16 / 9
  return options.mode === 'text' ? { kind: 'text', text: slides.map((slide) => `${slide.index + 1}. ${slide.title}\n${slide.paragraphs.join('\n')}`).join('\n\n') } : { kind: 'slides', slides, aspectRatio }
}

function respond(read) {
  Promise.resolve().then(read).then(
    data => parentPort.postMessage({ ok: true, data }),
    error => parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  )
}

if (workerData.retainWorkbook) {
  let page
  parentPort.on('message', query => respond(() => {
    page ??= openWorkbook()
    return page(query)
  }))
} else {
  respond(() => workerData.kind === 'sheet' ? openWorkbook()(options) : workerData.kind === 'document' ? readDocument() : readSlides())
}
