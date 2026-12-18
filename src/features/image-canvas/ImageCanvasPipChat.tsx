// SPDX-License-Identifier: MPL-2.0
import { useRef, useState, type ComponentProps } from 'react'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { PrototypeComposer } from '@/features/chat/composer/PrototypeComposer'
import { PrototypeMessageStream, type PrototypeMessageScrollControls } from '@/frontends/default/chat/PrototypeMessageStream'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { setImageCanvasPipMode, type ImageCanvasPipMode } from './imageCanvasState'

export interface ImageCanvasPipChatProps {
  readonly sessionId: string | null
  readonly sessionTitle: string
  readonly selectedCount: number
  readonly isGenerating: boolean
  readonly pipMode: ImageCanvasPipMode
  readonly composerOptions: ComponentProps<typeof PrototypeComposer>
}

export function ImageCanvasPipChat({
  sessionId,
  sessionTitle,
  selectedCount,
  isGenerating,
  pipMode,
  composerOptions,
}: ImageCanvasPipChatProps) {
  const uiText = usePrototypeText()
  const scrollControls = useRef<PrototypeMessageScrollControls | null>(null)
  const [, setScrolledUp] = useState(false)

  if (pipMode === 'minimized') {
    return (
      <div className="hbs-img-canvas-pip-orb-wrap" data-hbs-canvas-pip="minimized">
        <button
          type="button"
          className="hbs-img-canvas-pip-orb"
          aria-label={uiText('展开对话窗口')}
          data-hbs-tooltip={uiText('展开对话窗口')}
          onClick={() => setImageCanvasPipMode('compact')}
        >
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
          </svg>
          {(selectedCount > 0 || isGenerating) && (
            <span className="hbs-img-canvas-pip-orb__badge" aria-hidden="true">
              {selectedCount > 0 ? selectedCount : '…'}
            </span>
          )}
        </button>
      </div>
    )
  }

  const isExpanded = pipMode === 'expanded'

  return (
    <aside
      aria-label={uiText('画布悬浮对话窗口')}
      className={`hbs-img-canvas-pip${isExpanded ? ' hbs-img-canvas-pip--expanded' : ''}`}
      data-hbs-canvas-pip={pipMode}
    >
      <header className="hbs-img-canvas-pip__header">
        <button
          type="button"
          className="hbs-img-canvas-pip__title-btn"
          aria-expanded={isExpanded}
          data-hbs-tooltip={isExpanded ? uiText('收起最近对话') : uiText('展开最近对话')}
          onClick={() => setImageCanvasPipMode(isExpanded ? 'compact' : 'expanded')}
        >
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
          </svg>
          <span className="hbs-img-canvas-pip__title">{sessionTitle}</span>
          <svg
            aria-hidden="true"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ transform: isExpanded ? 'rotate(180deg)' : 'none' }}
          >
            <path d="m18 15-6-6-6 6" />
          </svg>
        </button>

        <button
          type="button"
          className="hbs-img-canvas-pip__min-btn"
          aria-label={uiText('最小化对话窗')}
          data-hbs-tooltip={uiText('最小化对话窗')}
          onClick={() => setImageCanvasPipMode('minimized')}
        >
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M5 12h14" />
          </svg>
        </button>
      </header>

      {isExpanded && (
        <div className="hbs-img-canvas-pip__messages">
          <WorkbenchErrorBoundary boundaryName="canvas-pip-messages" resetKeys={[sessionId]}>
            <PrototypeMessageStream
              sessionId={sessionId}
              compact
              visible
              composerScope="main"
              scrollControlsRef={scrollControls}
              onScrolledUpChange={setScrolledUp}
            />
          </WorkbenchErrorBoundary>
        </div>
      )}

      <div className="hbs-img-canvas-pip__composer">
        <WorkbenchErrorBoundary boundaryName="canvas-pip-composer" resetKeys={[sessionId]}>
          <PrototypeComposer
            {...composerOptions}
            sessionId={sessionId}
            visible
            draftScope="main"
            onMessageSubmitted={(input) => {
              composerOptions.onMessageSubmitted?.(input)
              scrollControls.current?.scrollToLatest()
            }}
            onOpenLedger={() => useWorkbenchStore.getState().openWorkbenchSurface('ledger', { sessionId })}
          />
        </WorkbenchErrorBoundary>
      </div>
    </aside>
  )
}
