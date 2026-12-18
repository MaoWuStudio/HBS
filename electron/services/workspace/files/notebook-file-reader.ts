// SPDX-License-Identifier: MPL-2.0
import { decodeWorkspaceText } from './workspace-text-codec'

interface NotebookDocument {
  nbformat: number; nbformat_minor: number; cells: unknown[]
  hasLiteralNumbers: boolean
}
interface NotebookReadAddress { path: string; source_version?: string }
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
class NotebookNumberLiteral { constructor(readonly source: string) {} }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof NotebookNumberLiteral)
}

function projectJsonValue(value: unknown): unknown {
  if (value instanceof NotebookNumberLiteral) return value.source
  if (Array.isArray(value)) return value.map(projectJsonValue)
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projectJsonValue(item)]))
  return value
}

function text(value: unknown, label: string): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value.join('')
  throw new Error(`Notebook ${label} must be a string or an array of strings.`)
}

function integer(value: unknown, fallback: number, minimum: number, label: string): number {
  const result = value ?? fallback
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < minimum) throw new Error(`Notebook ${label} must be an integer at least ${minimum}.`)
  return result
}

/** Compare decimal values without converting the source literal to a Number. */
function decimalIdentity(source: string): string {
  const negative = source.startsWith('-')
  const [mantissa, exponent = '0'] = (negative ? source.slice(1) : source).toLowerCase().split('e')
  const fractionalDigits = mantissa.includes('.') ? mantissa.length - mantissa.indexOf('.') - 1 : 0
  const coefficient = mantissa.replace('.', '').replace(/^0+/u, '')
  const digits = coefficient.replace(/0+$/u, '')
  if (!digits) return '0'
  const power = BigInt(exponent) - BigInt(fractionalDigits) + BigInt(coefficient.length - digits.length)
  return `${negative ? '-' : ''}${digits}e${power}`
}

export function parseNotebookFile(bytes: Buffer): NotebookDocument {
  const decoded = decodeWorkspaceText(bytes)
  if (!decoded) throw new Error('Notebook has no recognized text encoding. The original remains available as a file or attachment bytes.')
  let hasLiteralNumbers = false
  // The supported Electron/Node runtime exposes the original primitive token.
  // Recover it before rounding, overflow or underflow can alter stored outputs.
  const document: unknown = JSON.parse(decoded.content, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    if (context?.source === undefined) throw new Error('Notebook numeric source text is unavailable on this runtime. Read the original JSON instead.')
    if (Number.isFinite(value) && decimalIdentity(context.source) === decimalIdentity(String(value))) return value
    hasLiteralNumbers = true
    return new NotebookNumberLiteral(context.source)
  })
  if (!record(document) || document.nbformat !== 4 || !Array.isArray(document.cells)) {
    throw new Error('Structured notebook reads require nbformat 4 with a cells array. Use the ordinary text read for other notebook formats; the original is unchanged.')
  }
  return { nbformat: document.nbformat, nbformat_minor: integer(document.nbformat_minor, 0, 0, 'minor version'), cells: document.cells, hasLiteralNumbers }
}

function cellAt(document: NotebookDocument, index: number): Record<string, unknown> {
  const cell = document.cells[index]
  if (!record(cell)) throw new Error(`Notebook cell ${index} is missing or invalid.`)
  return cell
}

function projectBundle(bundle: unknown, selector: Record<string, unknown>, address: NotebookReadAddress) {
  if (!record(bundle)) throw new Error('Notebook output MIME bundle must be an object.')
  const data: Record<string, unknown> = {}
  const images: Array<{ mimeType: string; read: Record<string, unknown> }> = []
  const otherMimeTypes: string[] = []
  for (const [mimeType, value] of Object.entries(bundle)) {
    if (IMAGE_TYPES.some(type => type === mimeType)) {
      images.push({ mimeType, read: { ...address, format: 'notebook', notebook_image: { ...selector, mime_type: mimeType } } })
    } else if (mimeType.startsWith('text/') || mimeType === 'image/svg+xml') {
      data[mimeType] = text(value, mimeType)
    } else if (mimeType === 'application/json' || mimeType.endsWith('+json')) data[mimeType] = projectJsonValue(value)
    else otherMimeTypes.push(mimeType)
  }
  return { data, images, ...(otherMimeTypes.length ? { otherMimeTypes, guidance: 'Read the original JSON for these MIME values; this view does not interpret them.' } : {}) }
}

function projectOutput(output: unknown, cell: number, index: number, address: NotebookReadAddress) {
  if (!record(output) || typeof output.output_type !== 'string') throw new Error(`Notebook cell ${cell} output ${index} is invalid.`)
  return {
    index, outputType: output.output_type,
    ...(typeof output.name === 'string' ? { name: output.name } : {}),
    ...(output.text === undefined ? {} : { text: text(output.text, 'stream text') }),
    ...(typeof output.ename === 'string' ? { errorName: output.ename } : {}),
    ...(typeof output.evalue === 'string' ? { errorValue: output.evalue } : {}),
    ...(output.traceback === undefined ? {} : { traceback: Array.isArray(output.traceback)
      ? output.traceback.map(line => text(line, 'traceback line')).join('\n') : text(output.traceback, 'traceback') }),
    ...(output.data === undefined ? {} : projectBundle(output.data, { cell, output: index }, address)),
  }
}

/** A projection of stored cells only. It never runs code or renders active HTML. */
export function readNotebookCells(document: NotebookDocument, args: Readonly<Record<string, unknown>>, address: NotebookReadAddress) {
  const start = integer(args.start, 0, 0, 'start')
  const length = integer(args.length, 20, 1, 'length')
  const cells = document.cells.slice(start, start + length).map((_, offset) => {
    const index = start + offset, cell = cellAt(document, index)
    if (typeof cell.cell_type !== 'string') throw new Error(`Notebook cell ${index} has no cell_type.`)
    if (cell.outputs !== undefined && !Array.isArray(cell.outputs)) throw new Error(`Notebook cell ${index} outputs must be an array.`)
    if (cell.attachments !== undefined && !record(cell.attachments)) throw new Error(`Notebook cell ${index} attachments must be an object.`)
    return {
      index, ...(typeof cell.id === 'string' ? { id: cell.id } : {}), cellType: cell.cell_type,
      source: text(cell.source, 'cell source'),
      ...(cell.execution_count === null || typeof cell.execution_count === 'number' || cell.execution_count instanceof NotebookNumberLiteral ? { executionCount: projectJsonValue(cell.execution_count) } : {}),
      outputs: (cell.outputs as unknown[] | undefined ?? []).map((output, outputIndex) => projectOutput(output, index, outputIndex, address)),
      attachments: Object.entries(cell.attachments ?? {}).map(([name, bundle]) => ({ name, ...projectBundle(bundle, { cell: index, attachment: name }, address) })),
    }
  })
  const nextStart = start + cells.length < document.cells.length ? start + cells.length : null
  return {
    format: 'notebook' as const, nbformat: document.nbformat, nbformatMinor: document.nbformat_minor,
    totalCells: document.cells.length, start, offsetUnit: 'cells', cells,
    ...(document.hasLiteralNumbers ? { numberPrecision: 'Numbers whose decimal value would round, overflow or underflow are returned as their original JSON literal strings. Preserve those strings or use decimal/arbitrary-precision arithmetic; the original JSON is unchanged.' } : {}),
    nextRead: nextStart === null ? null : { ...address, format: 'notebook', start: nextStart, length },
    guidance: 'Stored outputs may be stale; no code was executed. Image read arguments inspect embedded images. HTML/SVG are inert source text. Ordinary text reads retain the original JSON.',
  }
}

export function readNotebookImage(document: NotebookDocument, selector: unknown) {
  if (!record(selector)) throw new Error('notebook_image requires a cell and either output or attachment selector.')
  const index = integer(selector.cell, -1, 0, 'image cell')
  const cell = cellAt(document, index)
  let bundle: unknown
  if (typeof selector.attachment === 'string' && selector.output === undefined) {
    bundle = record(cell.attachments) ? cell.attachments[selector.attachment] : undefined
  } else if (selector.attachment === undefined) {
    const outputIndex = integer(selector.output, -1, 0, 'image output')
    const output = Array.isArray(cell.outputs) ? cell.outputs[outputIndex] : undefined
    bundle = record(output) ? output.data : undefined
  } else throw new Error('Select either a notebook output or an attachment, never both.')
  if (!record(bundle)) throw new Error('Notebook image MIME bundle is missing.')
  const mimeType = selector.mime_type ?? IMAGE_TYPES.find(type => bundle[type] !== undefined)
  if (typeof mimeType !== 'string' || !IMAGE_TYPES.some(type => type === mimeType)) throw new Error('Notebook image reads support PNG, JPEG, WebP and GIF. Read SVG as source or render it with an admitted tool.')
  const base64 = text(bundle[mimeType], 'image data').replace(/\s/gu, '')
  if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(base64) || base64.length % 4 === 1) throw new Error('Notebook image is not valid Base64.')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.toString('base64').replace(/=+$/u, '') !== base64.replace(/=+$/u, '')) throw new Error('Notebook image is not valid Base64.')
  return { bytes, mimeType }
}
