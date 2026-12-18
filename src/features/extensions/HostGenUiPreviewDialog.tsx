// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, Maximize2, Minimize2, Quote, SlidersHorizontal, X } from 'lucide-react'
import {
  projectChatDeliveredUiArtifact,
  type ChatDeliveredUiArtifact,
} from '@shared/chat/chatUiArtifactDelivery'
import {
  GenUiSlot,
  useGenUiLatestSummary,
  type GenUiDraftActionPayload,
} from '@/features/gen-ui/GenUiInstanceHost'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeModalFocus } from '@/components/ui/usePrototypeModalFocus'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './HostGenUiPreviewDialog.css'

export interface HostExtensionUiArtifactSession {
  readonly key: string
  readonly secretaryThreadSessionId: string
  readonly secretaryMessageId: string
  readonly messageInActiveThread: boolean
  readonly ownerSessionId: string
  readonly ownerMessageId: string
  readonly canJumpToCodingSession: boolean
  readonly artifact: ChatDeliveredUiArtifact
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeMcpAppCandidate(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw
  const permissions = Array.isArray(raw.permissions)
    ? raw.permissions.map((permission) => (permission === 'clipboard-write' ? 'clipboardWrite' : permission))
    : raw.permissions
  return {
    ...raw,
    ...(permissions !== undefined ? { permissions } : {}),
  }
}

export function narrowResolvedSecretaryUiArtifact(
  raw: unknown,
  context: {
    readonly secretaryThreadSessionId: string
    readonly messageSessionId: string
    readonly secretaryMessageId: string
  },
): HostExtensionUiArtifactSession {
  if (!isPlainObject(raw)) throw new Error('交互视图不可用。')
  const ownerSessionId = typeof raw.ownerSessionId === 'string' ? raw.ownerSessionId.trim() : ''
  const ownerMessageId = typeof raw.ownerMessageId === 'string' ? raw.ownerMessageId.trim() : ''
  const canJumpToCodingSession = raw.canJumpToCodingSession === true
  if (!ownerSessionId || !ownerMessageId || !isPlainObject(raw.artifact)) {
    throw new Error('交互视图不可用。')
  }
  const artifactCandidate: Record<string, unknown> = {
    ...raw.artifact,
    ...(raw.artifact.mcpApp !== undefined ? { mcpApp: normalizeMcpAppCandidate(raw.artifact.mcpApp) } : {}),
  }
  const projected = projectChatDeliveredUiArtifact(artifactCandidate)
  if (!projected) throw new Error('交互视图不可用。')
  return Object.freeze({
    key: `${ownerSessionId}:${projected.artifactId}@${projected.revision}:${Date.now()}`,
    secretaryThreadSessionId: context.secretaryThreadSessionId,
    secretaryMessageId: context.secretaryMessageId,
    messageInActiveThread: context.messageSessionId === context.secretaryThreadSessionId,
    ownerSessionId,
    ownerMessageId,
    canJumpToCodingSession,
    artifact: projected,
  })
}

export function HostGenUiPreviewDialog({
  session,
  onDraftAction,
  onOpenCodingSession,
  onClose,
}: {
  readonly session: HostExtensionUiArtifactSession
  readonly onDraftAction: (action: GenUiDraftActionPayload) => void
  readonly onOpenCodingSession?: (sessionId: string) => void
  readonly onClose: () => void
}) {
  const uiText = usePrototypeText()
  const focus = usePrototypeModalFocus(true)
  useNativeSurfaceOverlay(true)
  const [maximized, setMaximized] = useState(false)
  const latestSummary = useGenUiLatestSummary(session.ownerSessionId, session.artifact)

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      className="hbs-host-gen-ui-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={focus.rootRef}
        className="hbs-host-gen-ui-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={session.artifact.title}
        data-screen-label="宿主交互视图预览"
        data-layout={session.artifact.preferredLayout}
        data-maximized={maximized ? 'true' : undefined}
        tabIndex={-1}
        onKeyDownCapture={focus.onKeyDownCapture}
        onKeyDown={focus.onKeyDown}
      >
        <header className="hbs-host-gen-ui-header">
          <div className="hbs-host-gen-ui-meta">
            <SlidersHorizontal size={15} className="hbs-host-gen-ui-icon" aria-hidden="true" />
            <strong className="hbs-host-gen-ui-title">{session.artifact.title}</strong>
            <span className="hbs-host-gen-ui-version">v{session.artifact.revision}</span>
            {session.artifact.mcpApp?.serverName && (
              <span className="hbs-host-gen-ui-badge">{session.artifact.mcpApp.serverName}</span>
            )}
          </div>
          <div className="hbs-host-gen-ui-actions">
            {session.canJumpToCodingSession && onOpenCodingSession && (
              <button
                type="button"
                className="hbs-host-gen-ui-btn"
                aria-label={uiText('打开源会话')}
                onClick={() => onOpenCodingSession(session.ownerSessionId)}
              >
                <ArrowUpRight size={13} aria-hidden="true" />
                <span>{uiText('打开源会话')}</span>
              </button>
            )}
            <button
              type="button"
              className="hbs-host-gen-ui-btn"
              aria-label={uiText('带入草稿')}
              onClick={() =>
                onDraftAction({
                  mode: 'attach_quote',
                  summaryText: latestSummary,
                })
              }
            >
              <Quote size={12} aria-hidden="true" />
              <span>{uiText('带入草稿')}</span>
            </button>
            <button
              type="button"
              className="hbs-host-gen-ui-icon-btn"
              data-hbs-tooltip={uiText(maximized ? '还原窗口尺寸' : '展开全窗口')}
              aria-label={uiText(maximized ? '还原窗口尺寸' : '展开全窗口')}
              onClick={() => setMaximized((current) => !current)}
            >
              {maximized ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </button>
            <button
              ref={focus.closeRef}
              type="button"
              className="hbs-host-gen-ui-icon-btn"
              data-hbs-tooltip={uiText('关闭')}
              aria-label={uiText('关闭')}
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className="hbs-host-gen-ui-stage">
          <GenUiSlot
            sessionId={session.ownerSessionId}
            messageId={session.ownerMessageId}
            artifact={session.artifact}
            mode="panel"
            active
            priority={10}
            onDraftAction={onDraftAction}
            onRequestClose={onClose}
          />
        </div>
      </div>
    </div>,
    document.body,
  )
}
