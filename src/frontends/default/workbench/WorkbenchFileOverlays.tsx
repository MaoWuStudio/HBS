// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { WorkbenchAnnotation } from './WorkbenchAnnotation'
import type { useWorkbenchFilesModel } from './useWorkbenchFilesModel'
import { FileSelectionTemplate } from '../templates/FileSelectionTemplate'
import { FileContextMenuTemplate } from '../templates/FileContextMenuTemplate'
import { usePrototypeText } from '@/i18n/usePrototypeText'

export function WorkbenchFileOverlays({ model, visible }: { model: ReturnType<typeof useWorkbenchFilesModel>; visible: boolean }) {
  const uiText = usePrototypeText()
  const annotations = model.annotations
  const panel = annotations.currentPanel
  const record = panel?.record
  const selection = model.selected
  const genericSelection = visible && selection && !selection.startLine && model.office.data?.kind !== 'sheet' && !annotations.currentDraft && !panel
  useEffect(() => {
    if (!genericSelection) return
    const outside = (event: MouseEvent) => { if (!(event.target instanceof Element) || !event.target.closest('[data-screen-label="选区浮出工具条"]')) model.clearSelection() }
    const scroll = () => model.clearSelection()
    document.addEventListener('mousedown', outside)
    window.addEventListener('scroll', scroll, true)
    return () => { document.removeEventListener('mousedown', outside); window.removeEventListener('scroll', scroll, true) }
  }, [genericSelection, model.clearSelection])
  const activeDraft = annotations.currentDraft
  const cancelDraft = useRef(annotations.cancelDraft)
  cancelDraft.current = annotations.cancelDraft
  useEffect(() => {
    if (!visible || !activeDraft) return
    // 母版的「写一条」卡片没有关闭钮（× 只画在 thread 分支里），↵ 是 aria-hidden 的键盘提示不是按钮，
    // 鼠标用户一个出口都没有；而卡片一直挂着，上面 genericSelection 那条 !currentDraft 又把新选区的
    // 气泡一并压住，人就卡死在这张卡片上。只收卡片、不动选区：选中的位置留着，气泡照旧浮回来。
    // 用 click 而不是选区气泡那条的 mousedown：captureSelection 挂在 onPointerUp 上，让它先跑完、
    // 选区落定了再撤草稿，否则旧 rect 上的气泡会先闪一下才被新选区顶掉。
    // installedAt 是这条的命门：打开卡片的那一下本身就是 click，而 React 会在这次派发中途就把本
    // effect 刷上，监听刚挂好就收到同一个 click（button 在 body 上的 portal 里，React 在 body 收，
    // 我在 document 收，紧随其后），草稿当场被自己撤掉——真机实测就是这样，「点批注毫无反应」。
    // 所以早于挂载时刻的事件一律不算。deps 只留 activeDraft：cancelDraft 每次渲染都是新函数，
    // 若跟着重挂，installedAt 会被无关渲染刷新，真正的关闭点击反而会被误判成「过期」。
    const installedAt = performance.now()
    const outside = (event: MouseEvent) => {
      if (event.timeStamp < installedAt || !(event.target instanceof Element) || event.target.closest('[data-anno-draft]')) return
      cancelDraft.current(activeDraft)
    }
    document.addEventListener('click', outside)
    return () => document.removeEventListener('click', outside)
  }, [visible, activeDraft])
  useNativeSurfaceOverlay(visible && Boolean(panel || annotations.currentDraft || genericSelection))
  const position = (rect?: { left: number; bottom: number }) => ({ left: Math.max(8, Math.min(rect?.left ?? window.innerWidth - 328, window.innerWidth - 308)), top: Math.max(8, Math.min((rect?.bottom ?? 80) + 6, window.innerHeight - 180)) })
  return createPortal(<>
    {genericSelection && <div style={{ position: 'fixed', ...position(selection.rect), zIndex: 116 }}><FileSelectionTemplate values={{ metaIndent: 0, bubbleTop: 0, bubbleBottom: 'auto', selBarLabel: uiText('文本'), wideCode: true, selBtnText: uiText('加入会话'), annoBtnText: uiText('批注'), addSelToCtx: () => { void model.addSelection() }, askSelToAI: () => { void model.addSelection() }, codeAnnoOpen: () => annotations.annotate(selection) }} /></div>}
    {visible && panel && !annotations.currentDraft && <div style={{ position: 'fixed', ...position(), zIndex: 118 }}>
      {record ? <WorkbenchAnnotation key={record.id} mode="thread" localAttachments quote={record.quote} note={record.note} createdAt={record.createdAt} attachments={record.attachments} replies={record.replies} resolved={record.resolved} busy={annotations.busy} error={annotations.error} onClose={annotations.closePanel}
        onSave={async (input) => { await annotations.reply(record.id, input) }}
        onResolve={() => { void annotations.mutate({ action: 'resolve', annotationId: record.id, resolved: true }).catch(() => {}) }} readAttachment={(attachmentId) => annotations.readAttachment(record.id, attachmentId)} saveAttachment={(attachmentId) => annotations.saveAttachment(record.id, attachmentId)} />
        : <FileContextMenuTemplate values={{ fmenuLeft: position().left, fmenuTop: position().top, fmenuName: uiText('文件批注'), fmenuItems: [
          ...annotations.summaries.map((item, index) => { const label = `${index + 1} · ${item.notePreview || item.quotePreview || uiText('附件批注')}`; return { label: item.resolved ? uiText('{{label}} · 已解决', { label }) : label, click: () => { void annotations.open(item.id) } } }),
          ...(annotations.nextCursor ? [{ label: uiText('加载更多批注'), click: () => { void annotations.refresh(annotations.nextCursor!) } }] : []),
          { label: uiText('批注此文件'), click: annotations.annotateFile }, { label: uiText('关闭'), click: annotations.closePanel },
        ] }} />}
      {annotations.error && <p role="alert" style={{ color: 'var(--danger)', fontSize: 12 }}>{annotations.error}</p>}
      {!record && annotations.skippedEntries > 0 && <p role="status" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>{uiText('{{count}} 项文件批注未能读取，原始记录已保留。', { count: annotations.skippedEntries })}</p>}
    </div>}
    {annotations.drafts.map((draft) => <div key={draft.key} data-anno-draft="1" hidden={!visible || draft.key !== annotations.key} style={{ position: 'fixed', ...position(draft.selection.rect), zIndex: 118 }}>
      <WorkbenchAnnotation mode="compose" localAttachments quote={draft.selection.text || draft.selection.sourceLabel || ''} note={draft.editing?.note} attachments={draft.editing?.attachments} busy={annotations.busy} error={draft.key === annotations.key ? annotations.error : null} onClose={() => annotations.cancelDraft(draft)} onSave={(input) => annotations.saveDraft(draft, input)} />
    </div>)}
    {visible && model.office.data?.kind === 'slides' && model.office.expandedSlide !== null && <div role="dialog" aria-label={uiText('演示文稿页面')} style={{ position: 'fixed', inset: '12%', zIndex: 117, padding: 24, borderRadius: 12, background: 'var(--surface-elevated)', border: '1px solid var(--border-subtle)', boxShadow: 'var(--shadow-pop)', overflow: 'auto' }}>
      <button type="button" aria-label={uiText('关闭演示文稿页面')} style={{ float: 'right' }} onClick={() => model.office.setExpandedSlide(null)}>×</button>
      <h2>{model.office.data.slides[model.office.expandedSlide]?.title}</h2>
      {model.office.data.slides[model.office.expandedSlide]?.paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
    </div>}
  </>, document.body)
}
