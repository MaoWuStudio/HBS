// SPDX-License-Identifier: MPL-2.0
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, X } from 'lucide-react'
import { useNativeDialog } from '@/components/ui/useNativeDialog'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { downloadAgentJson } from './prototypeAgentResources'
import type { UsageFormat } from './agentUsagePresentation'

/** Freeze exactly what the user previewed, even while a new usage snapshot arrives. */
export function UsageReportPreview({ format, title, description, filename, create, close }: {
  format: UsageFormat; title: string; description: string; filename: string; create: () => unknown; close: () => void
}) {
  const { text } = format
  const [report] = useState(create)
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef<HTMLButtonElement>(null)
  useNativeSurfaceOverlay(true)
  useNativeDialog(dialog, { initialFocus: dismiss, onDismiss: close })
  return createPortal(<dialog className="hbs-prediction-report" ref={dialog} aria-label={title}>
    <div className="hbs-usage-bar">
      <strong>{title}</strong>
      <button type="button" className="hbs-usage-btn" ref={dismiss} aria-label={text('关闭')} onClick={close}><X size={15} /></button>
    </div>
    <p>{description}</p>
    <pre tabIndex={0}>{JSON.stringify(report, null, 2)}</pre>
    <button type="button" className="hbs-usage-btn" onClick={() => downloadAgentJson(filename, report)}>
      <Download size={14} />{text('导出 JSON')}
    </button>
  </dialog>, document.body)
}
