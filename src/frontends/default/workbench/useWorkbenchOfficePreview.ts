// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useOfficeWorkbookPreview } from '@/features/files/useOfficeWorkbookPreview'
import { officePreviewKind, officeRangeLabel, type OfficeCellRange, type WorkspaceOfficePreview, type WorkspaceOfficePreviewOptions } from '@shared/workspace/officeFilePreview'
import type { WorkspaceFileOperationContext, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { usePrototypeText } from '@/i18n/usePrototypeText'

const FIRST_PAGE = { sheetIndex: 0, rowOffset: 0, columnOffset: 0 }

export function useWorkbenchOfficePreview({ file, workspacePath, context, visible }: { file: WorkspaceFileResource | null; workspacePath: string; context: WorkspaceFileOperationContext | null; visible: boolean }) {
  const uiText = usePrototypeText()
  const currentText = useRef(uiText)
  currentText.current = uiText
  const [loaded, setLoaded] = useState<{ key: string; data: WorkspaceOfficePreview } | null>(null)
  const [readError, setReadError] = useState<{ key: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [pageState, setPageState] = useState<{ key: string; value: typeof FIRST_PAGE } | null>(null)
  const [range, setRange] = useState<OfficeCellRange | null>(null)
  const [selection, setSelection] = useState<FileTextSelection | null>(null)
  const [reload, setReload] = useState(0)
  const [expandedSlide, setExpandedSlide] = useState<number | null>(null)
  const point = useRef<{ row: number; column: number } | null>(null)
  const selectionRect = useRef<FileTextSelection['rect']>({ left: 0, right: 0, top: 0, bottom: 0 })
  const pending = useRef(new Set<string>())
  const readRevision = useRef(0)
  const isOffice = Boolean(file && officePreviewKind(file.path))
  const key = `${workspacePath}\n${file?.path ?? ''}\n${file?.lastModifiedAt ?? ''}\n${file?.byteLength ?? ''}\n${reload}`
  const getWorkbookId = useOfficeWorkbookPreview(file?.path, key, visible)
  const data = loaded?.key === key ? loaded.data : null
  const error = readError?.key === key ? readError.text : null
  const page = pageState?.key === key ? pageState.value : FIRST_PAGE
  const revision = data?.revision
  const setError = (text: string | null) => setReadError(text === null ? null : { key, text })
  const owner = useRef(key)
  owner.current = key
  const read = useCallback(async (options: Omit<WorkspaceOfficePreviewOptions, 'requestId'>) => {
    if (!file || !workspacePath || !window.workbench?.readWorkspaceOfficePreview) throw new Error(currentText.current('当前环境无法读取 Office 文件。'))
    const requestId = crypto.randomUUID()
    pending.current.add(requestId)
    try {
      const opening = getWorkbookId()
      if (opening) {
        options = { ...options, workbookId: await opening }
        if (!pending.current.has(requestId)) throw new DOMException('Preview closed', 'AbortError')
      }
      return await window.workbench.readWorkspaceOfficePreview(workspacePath, file.path, { ...options, requestId }, context)
    }
    finally { pending.current.delete(requestId) }
  }, [file?.path, workspacePath, context, getWorkbookId])
  useEffect(() => {
    setLoaded(null); setReadError(null); setPageState(null); setRange(null); setSelection(null); setExpandedSlide(null)
    point.current = null
    return () => { readRevision.current += 1; for (const id of pending.current) void window.workbench?.cancelWorkspaceOfficePreview(id).catch(() => {}); pending.current.clear() }
  }, [key])
  useEffect(() => {
    if (!visible || !isOffice) return
    const request = ++readRevision.current
    setBusy(true); setError(null)
    void read({ ...page, rowLimit: 100, columnLimit: 20, ...(revision ? { expectedRevision: revision } : {}) }).then((next) => {
      if (request === readRevision.current && owner.current === key) setLoaded({ key, data: next })
    }).catch((failure) => { if (request === readRevision.current && owner.current === key) setError(String(failure)) }).finally(() => { if (request === readRevision.current) setBusy(false) })
    return () => { readRevision.current += 1; for (const id of pending.current) void window.workbench?.cancelWorkspaceOfficePreview(id).catch(() => {}); pending.current.clear() }
  }, [key, isOffice, page, read, visible])
  useEffect(() => {
    if (!visible || data?.kind !== 'sheet' || !range) { setSelection(null); return }
    let disposed = false
    void read({ mode: 'text', sheetIndex: data.sheetIndex, range, expectedRevision: data.revision }).then((result) => {
      if (!disposed && result.kind === 'text') setSelection({ text: result.text, sourceLabel: `${file?.path.split(/[\\/]/u).pop() ?? ''} · ${result.selectionLabel ?? officeRangeLabel(range)}`, rect: selectionRect.current })
    }).catch((failure) => { if (!disposed) setError(String(failure)) })
    return () => { disposed = true }
  }, [data, range, read, visible, file?.path])
  const cells = useMemo(() => new Map(data?.kind === 'sheet' ? data.cells.map((cell) => [`${cell.row}:${cell.column}`, cell]) : []), [data])
  const selectCell = (row: number, column: number, shift: boolean, element: HTMLElement) => {
    if (busy) return
    if (!shift || !point.current) point.current = { row, column }
    setRange({ startRow: Math.min(point.current.row, row), endRow: Math.max(point.current.row, row), startColumn: Math.min(point.current.column, column), endColumn: Math.max(point.current.column, column) })
    const rect = element.getBoundingClientRect()
    selectionRect.current = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
  }
  const clearSelection = () => { setRange(null); setSelection(null); point.current = null }
  const fullText = async () => {
    if (!data) return ''
    if (data.kind === 'document') return data.text
    const result = await read({ mode: 'text', ...(data.kind === 'sheet' ? { sheetIndex: data.sheetIndex, ...(range ? { range } : {}) } : {}), expectedRevision: data.revision })
    return result.kind === 'text' ? result.text : ''
  }
  return { data, isOffice, error, busy, page, cells, range: data ? range : null, selection: data ? selection : null, selectCell, clearSelection, fullText, expandedSlide, setExpandedSlide,
    setPage: (next: typeof FIRST_PAGE) => { clearSelection(); setPageState({ key, value: next }) }, reload: () => setReload((value) => value + 1),
  }
}
