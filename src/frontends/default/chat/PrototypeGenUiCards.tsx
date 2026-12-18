// SPDX-License-Identifier: MPL-2.0
import { Maximize2, Minimize2, PanelRightOpen, SlidersHorizontal } from 'lucide-react'
import type { ChatDeliveredUiArtifact } from '@shared/chat/chatUiArtifactDelivery'
import { RuntimeControls } from '@/features/runtime-preview/RuntimeControls'
import { GenUiSlot, useGenUiLatestSummary } from '@/features/gen-ui/GenUiInstanceHost'
import {
  closeGenUiWorkbenchView,
  genUiInstanceKey,
  genUiSurfaceKey,
  openGenUiWorkbenchView,
} from '@/features/gen-ui/genUiWorkbenchViews'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import './PrototypeGenUiCards.css'

function PrototypeGenUiCard({
  artifact,
  sessionId,
  messageId,
  readOnly = false,
  surfaceVisible = true,
  surfacePriority = 1,
}: {
  artifact: ChatDeliveredUiArtifact
  sessionId: string | null
  messageId?: string
  readOnly?: boolean
  surfaceVisible?: boolean
  surfacePriority?: number
}) {
  const uiText = usePrototypeText()
  const instanceKey = genUiInstanceKey(sessionId, artifact.artifactId, artifact.revision)
  const surface = genUiSurfaceKey(instanceKey)
  const inPanel = useWorkbenchStore(
    (state) => !readOnly && state.workbenchPanel.open && state.workbenchPanel.tabs.includes(surface),
  )
  const latestSummary = useGenUiLatestSummary(sessionId, artifact)
  const isDockedOrReadOnly = readOnly || inPanel

  return (
    <article
      className="hbs-gen-ui-card"
      data-hbs-gen-ui-artifact={artifact.artifactId}
      data-hbs-gen-ui-revision={artifact.revision}
      data-hbs-preferred-layout={artifact.preferredLayout}
      data-hbs-bridge-protocol={artifact.bridgeProtocol ?? 'hbs-gen-ui'}
      data-hbs-card-state={readOnly ? 'readonly' : inPanel ? 'docked' : 'inline'}
      style={artifact.mcpApp?.prefersBorder === false ? { borderColor: 'transparent', boxShadow: 'none' } : undefined}
      aria-label={`${artifact.title} v${artifact.revision}`}
    >
      {isDockedOrReadOnly ? (
        <>
          <header className="hbs-gen-ui-card-header">
            <div className="hbs-gen-ui-card-title-group">
              <SlidersHorizontal size={14} className="hbs-gen-ui-card-icon" aria-hidden="true" />
              <span className="hbs-gen-ui-card-title">{artifact.title}</span>
              <span className="hbs-gen-ui-card-version">v{artifact.revision}</span>
            </div>
            {!readOnly && inPanel && (
              <div className="hbs-gen-ui-card-actions">
                <button
                  type="button"
                  className="hbs-gen-ui-card-btn"
                  aria-label={uiText('定位工作面')}
                  onClick={() => openGenUiWorkbenchView(artifact, sessionId, messageId)}
                >
                  <PanelRightOpen size={12} aria-hidden="true" />
                  <span className="hbs-gen-ui-card-btn-label">{uiText('定位工作面')}</span>
                </button>
                <button
                  type="button"
                  className="hbs-gen-ui-card-btn"
                  aria-label={uiText('收回对话')}
                  onClick={() => closeGenUiWorkbenchView(instanceKey)}
                >
                  <Minimize2 size={12} aria-hidden="true" />
                  <span className="hbs-gen-ui-card-btn-label">{uiText('收回对话')}</span>
                </button>
              </div>
            )}
          </header>
          <div className="hbs-gen-ui-card-docked-banner">
            <span>{readOnly ? latestSummary : uiText('已在右侧工作面打开（保持实时交互状态）')}</span>
          </div>
        </>
      ) : (
        <>
          <div className="hbs-gen-ui-card-overlay">
            <button
              type="button"
              className="hbs-gen-ui-card-float-btn"
              title={`${artifact.title} · ${uiText('在工作面展开')}`}
              aria-label={uiText('在工作面展开')}
              onClick={() => openGenUiWorkbenchView(artifact, sessionId, messageId)}
            >
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          </div>
          {surfaceVisible && <RuntimeControls runtimeKey={instanceKey} scope={surfacePriority === 0 ? 'side' : 'main'} />}
          <GenUiSlot
            sessionId={sessionId}
            messageId={messageId}
            artifact={artifact}
            mode="inline"
            active={surfaceVisible}
            priority={surfacePriority}
          />
        </>
      )}
    </article>
  )
}

export function PrototypeGenUiCards({
  artifacts,
  sessionId,
  messageId,
  readOnly = false,
  surfaceVisible = true,
  surfacePriority = 1,
}: {
  artifacts: readonly ChatDeliveredUiArtifact[]
  sessionId?: string | null
  messageId?: string
  readOnly?: boolean
  surfaceVisible?: boolean
  surfacePriority?: number
}) {
  if (!artifacts.length) return null
  return (
    <div className="hbs-gen-ui-cards">
      {artifacts.map((artifact) => (
        <PrototypeGenUiCard
          key={`${artifact.artifactId}@${artifact.revision}`}
          artifact={artifact}
          sessionId={sessionId ?? null}
          messageId={messageId}
          readOnly={readOnly}
          surfaceVisible={surfaceVisible}
          surfacePriority={surfacePriority}
        />
      ))}
    </div>
  )
}
