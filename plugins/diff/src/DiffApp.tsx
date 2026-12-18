// SPDX-License-Identifier: MPL-2.0
import { useEffect } from 'react'
import { useWorkbenchDiffModel } from './useWorkbenchDiffModel'
import { DiffPageTemplate } from './templates/DiffPageTemplate'
import { DiffSidebarTemplate } from './templates/DiffSidebarTemplate'
import { CompactDiffTemplate, WorkbenchPanelDiffRow } from './templates/CompactDiffTemplate'
import { FileContextMenuTemplate } from '../../shared/FileContextMenuTemplate'
import { useDiffEnvironment, usePrototypeText } from './environment'
import './style.css'

export function DiffApp() {
  const { context, action } = useDiffEnvironment()
  const uiText = usePrototypeText()
  const visible = context.visible !== false
  const diff = useWorkbenchDiffModel({ visible, splitAvailable: context.expanded === true })
  const check = (label: string, on: boolean) => on ? `${label} ✓` : label
  useEffect(() => {
    if (!visible) return
    if (diff.review.error) void action({ type: 'notify', level: 'error', message: diff.review.error })
  }, [visible, diff.review.error, action])
  const width = Math.max(0, (context.sidebarWidth ?? 260) - 4)
  const peek = context.sidebarCollapsed && context.sidebarPeek
  const hidden = context.sidebarCollapsed && !peek
  return <>
    <div className="diff-workspace" aria-label={uiText('变更')}>
      {context.expanded && !context.transitioning && <div data-screen-label="二级侧栏" className="diff-sidebar" aria-hidden={hidden || undefined} inert={hidden}
        onMouseEnter={() => { void action({ type: 'sidebar-hold' }) }} onMouseLeave={() => { void action({ type: 'sidebar-release' }) }}
        style={{ width: context.sidebarCollapsed ? 0 : width, overflow: peek ? 'visible' : 'hidden' }}>
        <div className="diff-sidebar-inner" style={{ width, position: peek ? 'absolute' : 'relative', visibility: hidden ? 'hidden' : 'visible',
          borderRadius: peek ? 10 : 0, boxShadow: peek ? 'var(--shadow-float)' : 'none', zIndex: peek ? 25 : undefined }}>
          <div style={{ height: 42, flex: 'none' }} aria-hidden />
          <DiffSidebarTemplate values={diff.values} />
        </div>
      </div>}
      <div className="diff-main">
        {context.expanded ? <><div style={{ height: 44, flex: 'none' }} aria-hidden /><WorkbenchPanelDiffRow values={diff.values} /><DiffPageTemplate values={diff.values} /></>
          : <CompactDiffTemplate floating={context.floating} values={{ ...diff.values, panelIsDiff: true }} />}
      </div>
    </div>
    {visible && diff.filePickerOpen && <FileContextMenuTemplate values={{ fmenuName: uiText('切换文件'), fmenuLeft: Math.max(8, Math.min(diff.filePickerAt?.left ?? 8, window.innerWidth - 214)), fmenuTop: diff.filePickerAt?.top ?? 112,
      fmenuItems: [...diff.files.map(file => ({ label: file.path, click: () => diff.selectFile(file.path) })), { label: uiText('关闭'), click: () => diff.setFilePickerOpen(false) }] }} />}
    {visible && diff.fileMenu && <FileContextMenuTemplate values={{ fmenuName: diff.fileMenu.path.split('/').pop(), fmenuLeft: Math.min(diff.fileMenu.left, window.innerWidth - 214), fmenuTop: diff.fileMenu.top,
      fmenuItems: [
        { label: uiText('在 Files 中打开'), click: () => { diff.openFile(diff.fileMenu!.path); diff.setFileMenu(null) } },
        ...(diff.sourceSession ? [{ label: uiText('查看会话「{{name}}」的修改', { name: diff.sourceSession }), click: () => { diff.openSourceSession(); diff.setFileMenu(null) } }] : []),
        ...(diff.splitAvailable ? [{ label: check(uiText('并排对比'), diff.diffMode === 'split'), click: () => { diff.pickDiffMode('split'); diff.setFileMenu(null) } },
          { label: check(uiText('内联对比'), diff.diffMode === 'inline'), click: () => { diff.pickDiffMode('inline'); diff.setFileMenu(null) } }] : []),
        { label: check(uiText('自动换行'), diff.codeWrap), click: () => { diff.setCodeWrap(!diff.codeWrap); diff.setFileMenu(null) } },
        { label: uiText('采纳变更'), click: () => { diff.mutate('stage', diff.fileMenu!.path); diff.setFileMenu(null) } },
        { label: uiText('撤销采纳'), click: () => { diff.mutate('unstage', diff.fileMenu!.path); diff.setFileMenu(null) } },
        { label: uiText('丢弃未采纳变更'), click: () => { diff.mutate('discard', diff.fileMenu!.path); diff.setFileMenu(null) } },
        { label: uiText('关闭'), click: () => diff.setFileMenu(null) },
      ] }} />}
  </>
}
