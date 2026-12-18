// SPDX-License-Identifier: MPL-2.0
import { useRef, useState, type ComponentProps } from 'react'
import { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { useConversationColumnDrop } from '@/features/chat/composer/useConversationColumnDrop'
import { resetChatContext } from '@/features/chat/context/resetChatContext'
import { useWorkspaceGuideInitializer } from '@/features/chat/context/useWorkspaceGuideInitializer'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { useWorkbenchFileActions } from './WorkbenchFileActions'
import { PrototypeMessageStream, type PrototypeMessageScrollControls } from '../chat/PrototypeMessageStream'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { PanelContentTemplate } from '../templates/PanelContentTemplate'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'

export function WorkbenchSessionSurface({ visible, sessionId, composer, onSessionPicker, onOpenLedger, readingWidth = 720 }: { visible: boolean; sessionId: string | null; composer: ComponentProps<typeof PrototypeComposer>; onSessionPicker: () => void; onOpenLedger?: (sessionId: string | null) => void; readingWidth?: number }) {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const files = useWorkbenchFileActions()
  const guide = useWorkspaceGuideInitializer({ sessionId, onOpenFile: files.openFile })
  const openLedger = (targetSessionId: string | null) => {
    if (onOpenLedger) {
      onOpenLedger(targetSessionId)
      return
    }
    useWorkbenchStore.getState().openWorkbenchSurface('ledger', { sessionId: targetSessionId })
  }
  // 主侧列各自持有视口；显式回底和自动跟随共用该列的滚动所有者。
  const scrollControls = useRef<PrototypeMessageScrollControls | null>(null)
  const [scrolledUp, setScrolledUp] = useState(false)
  const columnDrop = useConversationColumnDrop(visible)
  const jumpToBottom = () => scrollControls.current?.scrollToLatest()
  const onCommand: ComponentProps<typeof PrototypeComposer>['onCommand'] = async (id) => {
    if (id === 'resume') { onSessionPicker(); return }
    if (id === 'init') { await guide.openInit(); return }
    if (id === 'clear') {
      if (!sessionId) return
      const result = await resetChatContext(sessionId)
      if (!result.ok) useWorkbenchStore.getState().addToast({ type: 'error', message: result.error.message })
      return
    }
    if (id === 'context') { openLedger(sessionId); return }
    await composer.onCommand(id)
  }
  const toBottomTip = ui.tip(uiText('回到底部'))
  return <><PanelContentTemplate values={{
    isSession: true, readingWidthPx: `${readingWidth}px`,
    columnDragActive: columnDrop.dragActive,
    columnDragEnter: columnDrop.columnDragProps.onDragEnter,
    columnDragOver: columnDrop.columnDragProps.onDragOver,
    columnDragLeave: columnDrop.columnDragProps.onDragLeave,
    columnDrop: columnDrop.columnDragProps.onDrop,
    scrollBottomOpacity: scrolledUp ? '1' : '0', scrollBottomHit: scrolledUp ? 'auto' : 'none', toBottomEnter: toBottomTip.enter, toBottomLeave: toBottomTip.leave, onScrollBottom: jumpToBottom,
  }} slots={{
    Messages: <WorkbenchErrorBoundary boundaryName="side-chat-messages" resetKeys={[sessionId]}><PrototypeMessageStream sessionId={sessionId} compact visible={visible} composerScope="side" scrollControlsRef={scrollControls} onScrolledUpChange={setScrolledUp} /></WorkbenchErrorBoundary>,
    Composer: () => <WorkbenchErrorBoundary boundaryName="side-chat-composer" resetKeys={[sessionId]}><PrototypeComposer {...composer} sessionId={sessionId} visible={visible} draftScope="side" externalDragActive={columnDrop.dragActive} externalDragAnnotate={columnDrop.dragAnnotate} onExternalDragReset={columnDrop.clearDrag} onDropReady={columnDrop.registerDropHandler} onCommand={onCommand} onMessageSubmitted={(input) => { composer.onMessageSubmitted?.(input); jumpToBottom() }} onOpenLedger={() => openLedger(sessionId)} /></WorkbenchErrorBoundary>,
  }} />{guide.initializer}</>
}
