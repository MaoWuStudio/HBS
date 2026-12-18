// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'

const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Preserve exact numeric literals in outputs and vendor metadata on Node 24+. */
export function editNotebookFile(content: string, input: unknown): string {
  if (!object(input) || Object.keys(input).some(key => !['cell', 'mode', 'source', 'cell_type'].includes(key))) throw new Error('Invalid notebook edit')
  const { cell, mode, source, cell_type: type } = input
  if (!['replace', 'insert', 'delete'].includes(String(mode))) throw new Error('Notebook mode must be replace, insert or delete')
  if (typeof cell !== 'string' && (!Number.isSafeInteger(cell) || Number(cell) < 0)) throw new Error('cell must be an exact ID or a zero-based index')
  if (mode !== 'delete' && typeof source !== 'string') throw new Error('Notebook source must be a string')
  if (type !== undefined && type !== 'code' && type !== 'markdown' && type !== 'raw') throw new Error('Invalid notebook cell_type')
  if (mode === 'insert' && type === undefined) throw new Error('Inserting a cell requires cell_type')
  const rawJson = (JSON as typeof JSON & { rawJSON?: (text: string) => unknown }).rawJSON
  if (!rawJson) throw new Error('Lossless notebook number support is unavailable')
  const plain: unknown = JSON.parse(content)
  if (!object(plain) || plain.nbformat !== 4 || !Array.isArray(plain.cells)) throw new Error('Notebook edits require nbformat 4')
  const document: unknown = JSON.parse(content, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    if (!context?.source) throw new Error('Notebook numeric source unavailable')
    return rawJson(context.source)
  })
  if (!object(document) || !Array.isArray(document.cells)) throw new Error('Notebook edits require cells')
  const cells: unknown[] = document.cells
  const matching = typeof cell === 'string' ? cells.flatMap((value, index) => object(value) && value.id === cell ? [index] : []) : [Number(cell)]
  if (matching.length !== 1) throw new Error('Notebook cell ID is missing or ambiguous')
  const index = matching[0]!
  if (index > cells.length || mode !== 'insert' && index === cells.length) throw new Error('Notebook cell index is out of range')
  if (mode === 'insert') cells.splice(index, 0, { id: randomUUID().replaceAll('-', '').slice(0, 12), cell_type: type, metadata: {}, source,
    ...(type === 'code' ? { outputs: [], execution_count: null } : {}) })
  else {
    const current = cells[index]
    if (!object(current)) throw new Error('Notebook cell is malformed')
    if (mode === 'delete') cells.splice(index, 1)
    else {
      if (current.cell_type !== 'code' && current.cell_type !== 'markdown' && current.cell_type !== 'raw') throw new Error('Unknown notebook cell type; original preserved')
      current.source = source
      if (type !== undefined) current.cell_type = type
      if (current.cell_type === 'code') { current.outputs = []; current.execution_count = null }
      else { delete current.outputs; delete current.execution_count }
    }
  }
  return JSON.stringify(document, null, 2) + (content.endsWith('\n') ? '\n' : '')
}
