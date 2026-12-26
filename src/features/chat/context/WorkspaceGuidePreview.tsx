// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { createPortal } from 'react-dom'
import { ConfigurationTemplate, type ConfigurationTemplateValues } from '@/frontends/default/templates/ConfigurationTemplate'
import { CodeBlockTemplate } from '@/frontends/default/templates/CodeBlockTemplate'
import { useWorkbenchStore } from '@/store'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { WORKSPACE_GUIDE_PATH, type PreparedWorkspaceGuide } from './workspaceGuide'

export function WorkspaceGuidePreview({ prepared, busy, error, onClose, onApply }: { prepared: PreparedWorkspaceGuide; busy: boolean; error: string | null; onClose: () => void; onApply: () => Promise<void> }) {
  const uiText = usePrototypeText()
  const [view, setView] = useState<'diff' | 'candidate' | 'original'>('diff')
  const [wrap, setWrap] = useState(true)
  const notify = (message: string, type: 'success' | 'error' | 'info') => useWorkbenchStore.getState().addToast({ message, type })
  useEffect(() => {
    if (!prepared) return
    const dialog = document.querySelector<HTMLElement>('[data-screen-label="编辑浮层"]')
    dialog?.setAttribute('aria-label', uiText('工作区指南变更')); dialog?.setAttribute('aria-modal', 'true')
    dialog?.querySelector<HTMLButtonElement>('button')?.focus()
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose(); return }
      if (event.key !== 'Tab') return
      const buttons = [...(dialog?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
      if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus() }
      else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus() }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [onClose, prepared, uiText])
  const text = prepared ? view === 'diff' ? prepared.diff : view === 'candidate' ? prepared.content : prepared.before?.content ?? '' : ''
  const { copied, copy } = useCopyFeedback(text)
  const code = <CodeBlockTemplate values={{ noPath: true, langLabel: view === 'diff' ? 'Diff' : 'Markdown', hasNums: false, rows: text.split('\n').map((line) => ({ toks: [{ s: line || ' ', c: view === 'diff' && line.startsWith('+') ? 'var(--success)' : view === 'diff' && line.startsWith('-') ? 'var(--danger)' : 'var(--text-primary)' }] })), wrapOn: wrap, wrapOff: !wrap, toggleWrap: () => setWrap(!wrap), copied, copy: () => { void copy(() => navigator.clipboard.writeText(text)).catch(() => notify(uiText('复制失败。'), 'error')) }, foldOn: false }} />
  const values: ConfigurationTemplateValues = { v: {
    edShow: Boolean(prepared), edCrumb: WORKSPACE_GUIDE_PATH, edTag: prepared?.workspaceName, edClose: onClose, edHasTabs: true,
    edTabs: ([['diff', uiText('变更')], ['candidate', uiText('候选全文')], ['original', uiText('现有内容')]] as const).map(([id, name]) => ({ name, on: view === id, weight: view === id ? 500 : 400, fg: view === id ? 'var(--text-primary)' : 'var(--text-secondary)', bg: view === id ? 'var(--selected)' : 'transparent', click: () => setView(id) })),
    edShowMeta: true, edHasNote: Boolean(error || prepared?.notes.length), edNote: error || prepared?.notes.join('\n'), edNoteBg: error ? 'var(--danger-soft)' : 'var(--accent-soft)',
    edMetas: [{ label: uiText('工作区'), isRO: true, text: prepared?.workspacePath }], edShowDoc: true,
    edHasFoot: true, edFootHint: uiText('仅更新工作区索引；原有内容保留。'), edActs: [
      { label: uiText('取消'), fg: 'var(--text-secondary)', bg: 'transparent', bd: '1px solid var(--border-strong)', click: onClose },
      { label: busy ? uiText('正在保存…') : uiText('应用变更'), w: 500, fg: 'var(--accent-contrast)', bg: 'var(--accent)', bd: 'none', click: () => { void onApply() } },
    ],
  } }

  return createPortal(<ConfigurationTemplate values={values} slots={{ EditorDocument: () => code }} />, document.body)
}
