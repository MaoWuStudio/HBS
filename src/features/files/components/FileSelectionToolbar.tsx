// SPDX-License-Identifier: MPL-2.0
import { createPortal } from 'react-dom'
import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { MessageSquarePlus, Sparkles, StickyNote } from 'lucide-react'
import { insertComposerReference } from '@/features/chat/composer/composerInsertion'
import type { FileTextSelection } from '@/features/files/fileTextSelection'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useWorkbenchStore } from '@/store'
import { resolveActiveSessionExecutionWorkspace } from '@/features/sessions/sessionWorkspaceSelectors'
import { useChatSkillCatalog } from '@/features/chat/composer/useChatSkillCatalog'
import { requestMethodSkillFocus } from '@/features/agent/methodSkillFocusBridge'
import { SkillPopover, SkillPresentationPopoverProvider } from '@/features/agent/components/SkillPresentationControls'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './CodeViewer.css'

export function FileSelectionToolbar({ selection, workspacePath, relativePath, visible = true, onComplete, onAnnotate }: {
  selection: FileTextSelection | null
  workspacePath: string | null | undefined
  relativePath: string
  visible?: boolean
  onComplete: () => void
  onAnnotate?: (selection: FileTextSelection) => void
}) {
  const uiText = usePrototypeText()
  const navigate = useNavigate()
  const sessionId = useWorkbenchStore((state) => state.currentSessionId)
  const chatWorkspacePath = useWorkbenchStore((state) => resolveActiveSessionExecutionWorkspace(state)?.path ?? null)
  const catalog = useChatSkillCatalog({ active: visible && Boolean(selection && workspacePath), workspacePath: chatWorkspacePath, sessionId })
  const skills = catalog.selectable.filter(entry => entry.asset.slots?.includes('files.selection'))
  useNativeSurfaceOverlay(visible && Boolean(selection && workspacePath))
  useEffect(() => {
    if (!visible || !selection) return
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { window.getSelection()?.removeAllRanges(); onComplete() } }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [visible, selection, onComplete])
  if (!visible || !selection || !workspacePath) return null
  const addQuote = () => insertComposerReference({ kind: 'quote', quote: { sourceRole: 'user', scope: 'selection', text: selection.text, sourceLabel: selection.sourceLabel ?? relativePath.split('/').pop() ?? relativePath,
        source: { workspacePath, relativePath, ...(selection.startLine ? { startLine: selection.startLine, endLine: selection.endLine ?? selection.startLine } : {}) },
      } })
  return createPortal(<SkillPresentationPopoverProvider><div className="file-selection-toolbar" role="toolbar" aria-label={uiText('文件选区操作')} style={{ left: Math.max(8, Math.min(window.innerWidth - 325, selection.rect.left)), top: selection.rect.bottom + 42 < window.innerHeight ? selection.rect.bottom + 6 : Math.max(8, selection.rect.top - 38) }} onPointerDown={(event) => event.preventDefault()}>
    <button type="button" onClick={() => { addQuote(); onComplete(); navigate('/chat') }}><MessageSquarePlus size={14} />{uiText('添加到对话')}</button>
    {onAnnotate && <button type="button" onClick={() => { onAnnotate(selection); onComplete() }}><StickyNote size={14} />{uiText('批注')}</button>}
    <SkillPopover id="file-selection-skills" label={uiText('文件选区技能')} trigger={<><Sparkles size={13} />{uiText('技能')}</>}><div className="skill-presentation-options">
      {catalog.loading && <p role="status">{uiText('正在读取技能…')}</p>}{catalog.error && <p className="annotation-error" role="alert">{catalog.error}<button type="button" onClick={catalog.retry}>{uiText('重试')}</button></p>}
      {skills.map((entry) => <button key={entry.asset.id} type="button" onClick={() => { addQuote(); insertComposerReference({ kind: 'skill', skillId: entry.asset.id, scope: entry.scope }); onComplete(); navigate('/chat') }}>{entry.asset.name}</button>)}
      {!catalog.loading && !skills.length && <p>{uiText('没有挂在文件选区的技能。')}</p>}
    </div><button type="button" className="skill-presentation-create" onClick={() => { requestMethodSkillFocus('manage', undefined, { slotId: 'files.selection' }); onComplete(); navigate('/agent?section=methods&tab=skills') }}>{uiText('管理技能…')}</button></SkillPopover>
  </div></SkillPresentationPopoverProvider>, document.body)
}
