// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useRef } from 'react'
import { officePreviewKind } from '@shared/workspace/officeFilePreview'

/** One visible spreadsheet owns its parsed workbook across page and selection reads. */
export function useOfficeWorkbookPreview(path: string | undefined, resourceKey: string, visible: boolean) {
  const opening = useRef<Promise<string> | undefined>(undefined)
  useEffect(() => () => {
    const pending = opening.current
    opening.current = undefined
    void pending?.then(id => window.workbench.closeWorkbookPreview(id)).catch(() => {})
  }, [resourceKey, visible])
  return useCallback(() => {
    if (!visible || !path || officePreviewKind(path) !== 'sheet' || !window.workbench?.openWorkbookPreview) return
    if (!opening.current) {
      const request = window.workbench.openWorkbookPreview()
      opening.current = request
      void request.catch(() => { if (opening.current === request) opening.current = undefined })
    }
    return opening.current
  }, [path, visible])
}
