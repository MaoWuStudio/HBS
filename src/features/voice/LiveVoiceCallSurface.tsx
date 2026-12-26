// SPDX-License-Identifier: MPL-2.0
import { createPortal } from 'react-dom'
import { LiveVideoSelector } from './LiveVideoSelector'
import { GroundcrawlMark } from '@/features/computer-use/GroundcrawlIcon'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { SecretaryCallWindow } from './SecretaryCallWindow'
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { LiveVoiceDelegatedTaskStatus } from '@shared/contracts/modalityRouting'
import { liveIslandScale } from '@shared/live/liveIslandState'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import {
  hangupGlobalLiveVoiceCall,
  useHostLiveDynamicIsland,
  useLiveDesktopLabel,
  interruptGlobalLiveVoiceCall,
  refreshLiveVoiceAudioDevices,
  retryLiveVoiceMicrophone,
  resolveLiveVoiceAdminPrompt,
  resolveLiveVoiceConflictPrompt,
  selectLiveVoiceInputDevice,
  selectLiveVoiceOutputDevice,
  setLiveVoiceCollapsed,
  toggleLiveVoiceMicMute,
  toggleLiveVoiceSpeakerMute,
  useLiveVoiceSnapshot,
  type LiveVoiceAdminPromptState,
  type LiveVoiceConflictPromptState,
  type LiveVoiceRuntimeSnapshot,
} from './liveVoiceController'
import './LiveVoiceCallSurface.css'

type VoiceFloor = 'user' | 'assistant' | 'thinking' | 'idle'

interface IslandCoordinates {
  readonly left: number
  readonly top: number
}

let savedIslandPosition: IslandCoordinates | null = null

export function __resetLiveVoiceIslandPositionForTests(): void {
  savedIslandPosition = null
}

function clampIslandCoordinates(
  left: number,
  top: number,
  element: HTMLElement | null,
): IslandCoordinates {
  const margin = 8
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const width = element?.offsetWidth || 210
  const height = element?.offsetHeight || 45
  const maxLeft = Math.max(margin, vw - width - margin)
  const maxTop = Math.max(margin, vh - height - margin)
  return {
    left: Math.round(Math.max(margin, Math.min(left, maxLeft))),
    top: Math.round(Math.max(margin, Math.min(top, maxTop))),
  }
}

function floatingIslandScale() {
  const { availWidth, availHeight } = window.screen
  const scale = availWidth && availHeight ? liveIslandScale(availWidth, availHeight) : 1.25
  return Math.min(scale, Math.max(1, (window.innerWidth - 32) / 292))
}

function resolveVoiceFloor(snapshot: LiveVoiceRuntimeSnapshot): {
  readonly floor: VoiceFloor
  readonly energy: number
} {
  if (snapshot.status === 'speaking' || (snapshot.closingByAssistant && snapshot.outputLevel > 0)) {
    return {
      floor: snapshot.speakerMuted ? 'idle' : 'assistant',
      energy: snapshot.speakerMuted ? 0 : snapshot.outputLevel,
    }
  }
  if (snapshot.status === 'thinking') {
    return { floor: 'thinking', energy: 0.25 }
  }
  if ((snapshot.status === 'listening' || snapshot.status === 'ready') && !snapshot.muted && !snapshot.closingByAssistant) {
    return { floor: 'user', energy: snapshot.micLevel }
  }
  return { floor: 'idle', energy: 0 }
}

function microphoneHint(snapshot: LiveVoiceRuntimeSnapshot, uiText: (text: string) => string) {
  if (snapshot.muted || snapshot.closingByAssistant || snapshot.status === 'error') return null
  switch (snapshot.micIssue) {
    case 'weak': return uiText('输入电平低')
    case 'stalled': return uiText('语音发送停滞')
    case 'interrupted': return uiText('麦克风输入中断')
    case 'missing': return uiText('麦克风已断开')
    case 'failed': return uiText('麦克风重连失败')
    default: return null
  }
}

function audioDeviceOptions(
  devices: LiveVoiceRuntimeSnapshot['inputDevices'],
  selected: string,
  defaultLabel: string,
  disconnectedLabel: string,
) {
  // Keep the selected value in the native control. Otherwise it displays the
  // first available device and choosing that device cannot fire a change.
  return <>
    {selected !== 'default' && !devices.some(device => device.deviceId === selected) && (
      <option value={selected} disabled>{disconnectedLabel}</option>
    )}
    {!devices.some(device => device.deviceId === 'default') && <option value="default">{defaultLabel}</option>}
    {devices.map(device => <option key={device.deviceId} value={device.deviceId}>{device.label}</option>)}
  </>
}

function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.trunc(seconds))
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function formatLiveToolName(toolName: string, uiText: (key: string) => string): string {
  switch (toolName) {
    case 'annotate_screen':
      return uiText('标注')
    case 'delegate_to_session_agent':
      return uiText('转交主会话执行')
    case 'cancel_session_task':
      return uiText('停止后台任务')
    case 'web_search':
      return uiText('联网搜索')
    case 'read_workspace_file':
      return uiText('读取文件')
    case 'list_workspace_files':
      return uiText('浏览目录')
    case 'end_voice_call':
      return uiText('结束通话')
    default:
      return toolName
  }
}

function resolveDelegationBadge(
  status: LiveVoiceDelegatedTaskStatus,
  uiText: (key: string) => string,
): {
  readonly label: string
  readonly islandLabel: string | null
  readonly tone: 'working' | 'attention' | 'completed' | 'danger'
  readonly urgent: boolean
} | null {
  switch (status) {
    case 'working':
      return {
        label: uiText('主会话执行中'),
        islandLabel: null,
        tone: 'working',
        urgent: false,
      }
    case 'waiting_approval':
      return {
        label: uiText('等待审批确认'),
        islandLabel: uiText('待审批'),
        tone: 'attention',
        urgent: true,
      }
    case 'waiting_question':
      return {
        label: uiText('等待问题确认'),
        islandLabel: uiText('待确认'),
        tone: 'attention',
        urgent: true,
      }
    case 'completed':
      return {
        label: uiText('后台任务已完成'),
        islandLabel: null,
        tone: 'completed',
        urgent: false,
      }
    case 'failed':
      return {
        label: uiText('后台任务异常'),
        islandLabel: uiText('异常'),
        tone: 'danger',
        urgent: true,
      }
    default:
      return null
  }
}

function MicSvg({ muted }: { muted: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {muted ? (
        <>
          <line x1="2" y1="2" x2="22" y2="22" />
          <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
          <path d="M5 10v2a7 7 0 0 0 12 5" />
          <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
          <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
          <line x1="12" y1="19" x2="12" y2="22" />
        </>
      ) : (
        <>
          <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
          <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
          <line x1="12" y1="19" x2="12" y2="22" />
        </>
      )}
    </svg>
  )
}

function SpeakerSvg({ muted }: { muted: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      {muted ? (
        <>
          <line x1="22" y1="9" x2="16" y2="15" />
          <line x1="16" y1="9" x2="22" y2="15" />
        </>
      ) : (
        <>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </>
      )}
    </svg>
  )
}

function LiveVoiceDockedCard({
  snapshot,
  floor,
  energy,
}: {
  readonly snapshot: LiveVoiceRuntimeSnapshot
  readonly floor: VoiceFloor
  readonly energy: number
}) {
  const uiText = usePrototypeText()
  const micSelectId = useId()
  const speakerSelectId = useId()
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)
  const devicePopoverRef = useRef<HTMLDivElement | null>(null)
  const deviceBtnRef = useRef<HTMLButtonElement | null>(null)
  const [deviceOpen, setDeviceOpen] = useState(false)

  useNativeSurfaceOverlay(deviceOpen, () => [devicePopoverRef.current, deviceBtnRef.current])

  useEffect(() => {
    const box = transcriptBoxRef.current
    if (box && stickToBottomRef.current) {
      box.scrollTop = box.scrollHeight
    }
  }, [snapshot.entries, snapshot.pendingModelSwitch])

  useEffect(() => {
    if (!deviceOpen) return
    void refreshLiveVoiceAudioDevices()
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (devicePopoverRef.current?.contains(target) || deviceBtnRef.current?.contains(target)) {
        return
      }
      setDeviceOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setDeviceOpen(false)
        deviceBtnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [deviceOpen])

  const micHint = microphoneHint(snapshot, uiText)
  const speakerLabel = snapshot.closingByAssistant
    ? uiText('正在结束…')
    : snapshot.status === 'connecting'
      ? uiText('正在连接…')
      : snapshot.status === 'error'
        ? uiText('连接异常')
        : snapshot.status === 'speaking'
          ? uiText('正在回复…')
          : snapshot.status === 'thinking'
            ? uiText('思考中…')
            : snapshot.muted
              ? uiText('麦克风已静音')
              : snapshot.micLevel > 0.04
                ? uiText('你')
                : uiText('正在聆听…')

  const barHeights = [
    0.38 + energy * 0.48,
    0.54 + energy * 0.6,
    0.42 + energy * 0.5,
  ]

  const delegationBadge = resolveDelegationBadge(snapshot.delegatedTaskStatus, uiText)
  const friendlyToolName = snapshot.activeTool ? formatLiveToolName(snapshot.activeTool.toolName, uiText) : ''

  return (
    <div
      className="hbs-live-dock-card"
      data-status={snapshot.status}
      data-floor={floor}
    >
      <div className="hbs-live-dock-seam-clip" aria-hidden="true">
        <span className="hbs-live-dock-seam-glow hbs-live-dock-seam-glow--user" />
        <span className="hbs-live-dock-seam-glow hbs-live-dock-seam-glow--assistant" />
        <span className="hbs-live-dock-seam-glow hbs-live-dock-seam-glow--thinking" />
      </div>

      <div className="hbs-live-dock-header">
        <div className="hbs-live-dock-status-group">
          <span
            className="hbs-live-wave-badge"
            data-floor={floor}
            data-status={snapshot.status}
            aria-hidden="true"
          >
            {barHeights.map((scale, idx) => (
              <span
                key={idx}
                className="hbs-live-wave-bar"
                style={{ transform: `scaleY(${Math.min(1.18, scale).toFixed(2)})` }}
              />
            ))}
          </span>
          {micHint && (snapshot.micIssue !== 'weak' || floor === 'user') ? (
            <button type="button" className="hbs-live-speaker-title hbs-live-mic-action"
              aria-expanded={deviceOpen} data-hbs-tooltip={uiText('检查麦克风输入')}
              onClick={() => setDeviceOpen(true)}>{micHint}</button>
          ) : <span className="hbs-live-speaker-title">{speakerLabel}</span>}
          {snapshot.startedAt !== null && (
            <span className="hbs-live-timer">{formatCallDuration(snapshot.elapsedSeconds)}</span>
          )}
          {delegationBadge && (
            <span
              className="hbs-live-delegation-chip"
              data-tone={delegationBadge.tone}
              role={delegationBadge.urgent ? 'status' : undefined}
            >
              <span className="hbs-live-delegation-dot" aria-hidden="true" />
              <span>{delegationBadge.label}</span>
            </span>
          )}
          {snapshot.activeTool && snapshot.activeTool.toolName !== 'delegate_to_session_agent' && (
            <span className="hbs-live-tool-chip">
              {snapshot.activeTool.status === 'running'
                ? `${uiText('工具')} · ${friendlyToolName}`
                : snapshot.activeTool.status === 'completed'
                  ? `${uiText('已完成')} · ${friendlyToolName}`
                  : `${uiText('失败')} · ${friendlyToolName}`}
            </span>
          )}
        </div>

        <div className="hbs-live-dock-actions">
          <LiveVideoSelector
            snapshot={snapshot}
            autoOpenNonce={snapshot.videoPickerRequestNonce}
            renderControls={(video, sharedAudio) => <>
              {video}
              <button type="button" className="hbs-live-icon-btn hbs-live-interrupt-btn"
                aria-label={uiText('打断播报')} data-hbs-tooltip={uiText('打断播报')}
                disabled={snapshot.status !== 'speaking' || snapshot.closingByAssistant}
                onClick={interruptGlobalLiveVoiceCall}>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <rect x="4" y="4" width="12" height="12" rx="2" />
                </svg>
              </button>

              <button
                type="button"
                className="hbs-live-icon-btn"
                aria-label={uiText('麦克风静音')} data-hbs-tooltip={uiText('麦克风静音')}
                aria-pressed={snapshot.muted}
                disabled={snapshot.status === 'connecting' || snapshot.status === 'error' || snapshot.closingByAssistant}
                onClick={toggleLiveVoiceMicMute}
              >
                <MicSvg muted={snapshot.muted} />
              </button>

              <button
                type="button"
                className="hbs-live-icon-btn"
                aria-label={uiText('扬声器静音')} data-hbs-tooltip={uiText('扬声器静音')}
                aria-pressed={snapshot.speakerMuted}
                disabled={snapshot.status === 'connecting' || snapshot.status === 'error'}
                onClick={toggleLiveVoiceSpeakerMute}
              >
                <SpeakerSvg muted={snapshot.speakerMuted} />
              </button>
              {sharedAudio}
            </>}
          />

          <button
            ref={deviceBtnRef}
            type="button"
            className="hbs-live-icon-btn"
            aria-label={uiText('音频设备')} data-hbs-tooltip={uiText('音频设备')}
            aria-expanded={deviceOpen}
            disabled={snapshot.status === 'connecting'}
            onClick={() => setDeviceOpen((prev) => !prev)}
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
              <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
            </svg>
          </button>

          <button
            type="button"
            className="hbs-live-icon-btn"
            aria-label={uiText('收起为悬浮条')} data-hbs-tooltip={uiText('收起为悬浮条')}
            onClick={() => setLiveVoiceCollapsed(true)}
          >
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>

          <button
            type="button"
            className="hbs-live-end-btn"
            aria-label={uiText('结束通话')} data-hbs-tooltip={uiText('结束通话')}
            onClick={() => {
              void hangupGlobalLiveVoiceCall()
            }}
          >
            <svg
              aria-hidden="true"
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
            <span>{uiText('结束')}</span>
          </button>

          {deviceOpen && (
            <div ref={devicePopoverRef} className="hbs-live-device-popover">
              {snapshot.channelBadge && (
                <div className="hbs-live-device-channel">{snapshot.channelBadge}</div>
              )}
              <div className="hbs-live-device-field">
                <label htmlFor={micSelectId} className="hbs-live-device-label">
                  {uiText('麦克风输入')}
                </label>
                <ThemedSelect
                  id={micSelectId}
                  className="hbs-live-device-select"
                  value={snapshot.selectedInputDeviceId}
                  onChange={(event) => {
                    void selectLiveVoiceInputDevice(event.currentTarget.value)
                  }}
                >
                  {audioDeviceOptions(snapshot.inputDevices, snapshot.selectedInputDeviceId,
                    uiText('默认麦克风'), uiText('麦克风已断开'))}
                </ThemedSelect>
                <button type="button" className="hbs-live-mic-action" disabled={snapshot.closingByAssistant || snapshot.status === 'error'}
                  onClick={() => void retryLiveVoiceMicrophone()}>{uiText('重连当前麦克风')}</button>
              </div>
              <div className="hbs-live-device-field">
                <label htmlFor={speakerSelectId} className="hbs-live-device-label">
                  {uiText('扬声器输出')}
                </label>
                <ThemedSelect
                  id={speakerSelectId}
                  className="hbs-live-device-select"
                  value={snapshot.selectedOutputDeviceId}
                  onChange={(event) => {
                    void selectLiveVoiceOutputDevice(event.currentTarget.value)
                  }}
                >
                  {audioDeviceOptions(snapshot.outputDevices, snapshot.selectedOutputDeviceId,
                    uiText('默认扬声器'), uiText('输出设备已断开'))}
                </ThemedSelect>
              </div>
            </div>
          )}
        </div>
      </div>

      {snapshot.errorMessage && (
        <div className="hbs-live-dock-error" role="alert">
          {snapshot.errorMessage}
        </div>
      )}

      <div
        ref={transcriptBoxRef}
        className="hbs-live-dock-transcript"
        onScroll={(event) => {
          const el = event.currentTarget
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
        }}
      >
        {snapshot.entries.length === 0 ? (
          snapshot.status === 'connecting' ? (
            <div className="hbs-live-dock-connecting">{uiText('正在连接实时语音…')}</div>
          ) : null
        ) : (
          snapshot.entries.map((entry) => (
            <Fragment key={entry.id}>
              {entry.switchedToModel && (
                <div className="hbs-live-dock-model-switch">
                  {uiText('通话模型已切换到 {{model}}', { model: entry.switchedToModel })}
                </div>
              )}
              <div className="hbs-live-dock-line" data-role={entry.role}>
                <span className="hbs-live-dock-role">
                  {entry.unverified ? uiText('待确认') : entry.role === 'user' ? uiText('我') : uiText('助手')}
                </span>
                <span className="hbs-live-dock-line-text">
                  {entry.unverified && <strong>{uiText('转写延迟，未自动执行。请重新说明。')} </strong>}
                  {entry.text}
                </span>
              </div>
            </Fragment>
          ))
        )}
        {snapshot.pendingModelSwitch && (
          <div className="hbs-live-dock-model-switch" role="status">
            {uiText('通话模型已切换到 {{model}}', { model: snapshot.pendingModelSwitch })}
          </div>
        )}
      </div>
    </div>
  )
}

export function LiveVoiceComposerAttachment({
  sessionId,
  visible,
  children,
}: {
  readonly sessionId: string | null | undefined
  readonly visible: boolean
  readonly children?: ReactNode
}) {
  const snapshot = useLiveVoiceSnapshot()
  const normalizedTarget = sessionId ?? null
  const hostVisible = useHostLiveDynamicIsland()
  const isDockedHere = Boolean(
    visible && !hostVisible && !snapshot.secretary
    && snapshot.active
    && !snapshot.collapsed
    && snapshot.sessionId === normalizedTarget,
  )

  const { floor, energy } = isDockedHere
    ? resolveVoiceFloor(snapshot)
    : { floor: 'idle' as const, energy: 0 }
  const shellStyle = isDockedHere
    ? ({
        '--hbs-voice-scale': (1 + energy * 0.12).toFixed(3),
        '--hbs-voice-boost': (0.48 + energy * 0.52).toFixed(3),
      } as CSSProperties)
    : undefined

  return (
    <div
      className="hbs-voice-composer-shell"
      data-voice-active={isDockedHere ? 'true' : undefined}
      data-voice-floor={isDockedHere ? floor : undefined}
      style={shellStyle}
    >
      {isDockedHere ? (
        <LiveVoiceDockedCard snapshot={snapshot} floor={floor} energy={energy} />
      ) : null}
      <div className="hbs-voice-composer-slot">
        {isDockedHere ? (
          <div className="hbs-voice-ambient-glow" aria-hidden="true">
            <span className="hbs-voice-ambient-halo hbs-voice-ambient-halo--user" />
            <span className="hbs-voice-ambient-halo hbs-voice-ambient-halo--assistant" />
            <span className="hbs-voice-ambient-halo hbs-voice-ambient-halo--thinking" />
          </div>
        ) : null}
        <div className="hbs-voice-composer-content">{children}</div>
      </div>
    </div>
  )
}

function LiveVoiceAdminElevationDialog({
  prompt,
}: {
  readonly prompt: LiveVoiceAdminPromptState
}) {
  const uiText = usePrototypeText()
  const cardRef = useRef<HTMLDivElement | null>(null)
  useNativeSurfaceOverlay(true, () => [cardRef.current])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !prompt.busy) {
        event.stopPropagation()
        void resolveLiveVoiceAdminPrompt('cancel')
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [prompt.busy])

  if (typeof document === 'undefined') return null
  const titleText = uiText(prompt.needsUpdate ? '更新管理员级桌面操控权限' : '启用管理员级桌面操控权限')
  const descText = uiText(
    prompt.needsUpdate
      ? '桌面控制组件已更新，授权一次 Windows 管理员权限即可恢复默认以管理员身份操控高权限窗口。'
      : '实时语音默认使用管理员级桌面操控权限，以便直接聚焦并操控反重力、任务管理器等高权限窗口。一次 Windows 授权长期有效，重启后无需重复确认。',
  )
  return createPortal(
    <div
      className="hbs-live-admin-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !prompt.busy) {
          void resolveLiveVoiceAdminPrompt('cancel')
        }
      }}
    >
      <div
        ref={cardRef}
        className="hbs-live-admin-modal"
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
      >
        <div className="hbs-live-admin-modal__title">
          {titleText}
        </div>
        <div className="hbs-live-admin-modal__desc">
          {descText}
        </div>
        {prompt.errorMessage && (
          <div className="hbs-live-admin-modal__error" role="alert">
            {prompt.errorMessage}
          </div>
        )}
        <div className="hbs-live-admin-modal__actions">
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            data-primary="true"
            disabled={prompt.busy}
            autoFocus
            onClick={() => {
              void resolveLiveVoiceAdminPrompt('elevate')
            }}
          >
            {prompt.busy ? uiText('正在请求授权…') : uiText('授权管理员权限并通话')}
          </button>
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            disabled={prompt.busy}
            onClick={() => {
              void resolveLiveVoiceAdminPrompt('standard')
            }}
          >
            {uiText('仅以普通权限通话')}
          </button>
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            data-subtle="true"
            disabled={prompt.busy}
            onClick={() => {
              void resolveLiveVoiceAdminPrompt('cancel')
            }}
          >
            {uiText('取消')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function LiveVoiceCallConflictDialog({
  prompt,
  onJumpToSession,
}: {
  readonly prompt: LiveVoiceConflictPromptState
  readonly onJumpToSession: (sessionId: string | null) => void
}) {
  const uiText = usePrototypeText()
  const cardRef = useRef<HTMLDivElement | null>(null)
  useNativeSurfaceOverlay(true, () => [cardRef.current])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        void resolveLiveVoiceConflictPrompt('cancel')
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  if (typeof document === 'undefined') return null
  const titleText = `${uiText('当前正在与')}「${prompt.activeOwnerLabel}」${uiText('通话中')}`
  const descText = uiText('同一时间仅支持一路实时语音通话。你可以切回当前通话，或挂断当前通话并在此会话开启。')
  return createPortal(
    <div
      className="hbs-live-admin-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          void resolveLiveVoiceConflictPrompt('cancel')
        }
      }}
    >
      <div
        ref={cardRef}
        className="hbs-live-admin-modal hbs-live-conflict-modal"
        role="dialog"
        aria-modal="true"
        aria-label={titleText}
      >
        <div className="hbs-live-admin-modal__title">{titleText}</div>
        <div className="hbs-live-admin-modal__desc">{descText}</div>
        <div className="hbs-live-admin-modal__actions">
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            data-primary="true"
            data-conflict-action="switch"
            autoFocus
            onClick={() => {
              void resolveLiveVoiceConflictPrompt('switch', onJumpToSession)
            }}
          >
            {`${uiText('切回')}「${prompt.activeOwnerLabel}」${uiText('通话')}`}
          </button>
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            data-conflict-action="replace"
            onClick={() => {
              void resolveLiveVoiceConflictPrompt('replace', onJumpToSession)
            }}
          >
            {uiText('挂断并在此开启')}
          </button>
          <button
            type="button"
            className="hbs-live-video-consent__btn"
            data-subtle="true"
            data-conflict-action="cancel"
            onClick={() => {
              void resolveLiveVoiceConflictPrompt('cancel')
            }}
          >
            {uiText('取消')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function LiveVoiceFloatingIsland({
  visibleSessionIds,
  aboveComposer,
  secretaryPage,
  onJumpToSession,
}: {
  readonly visibleSessionIds: readonly (string | null | undefined)[]
  readonly secretaryPage?: boolean
  readonly aboveComposer: boolean
  readonly onJumpToSession: (sessionId: string | null) => void
}) {
  const uiText = usePrototypeText()
  const snapshot = useLiveVoiceSnapshot()
  const islandRef = useRef<HTMLElement | null>(null)
  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    offsetX: number
    offsetY: number
    moved: boolean
  } | null>(null)
  const suppressJumpClickRef = useRef(false)
  const liveAnnounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [coords, setCoords] = useState<IslandCoordinates | null>(() => savedIslandPosition)
  const [scale, setScale] = useState(floatingIslandScale)
  const [dragging, setDragging] = useState(false)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')

  const sessionTitle = useWorkbenchStore((state) =>
    snapshot.sessionId
      ? state.sessions.find((entry) => entry.id === snapshot.sessionId)?.title ?? null
      : null,
  )

  const boundSessionVisible = snapshot.secretary ? !!secretaryPage : visibleSessionIds.some(
    (visibleId) => visibleId !== undefined && (visibleId ?? null) === snapshot.sessionId,
  )
  const secretaryVisible = Boolean(snapshot.active && snapshot.secretary)
  const hostIsland = useHostLiveDynamicIsland()
  const desktopLabel = useLiveDesktopLabel(snapshot.sessionId)
  const secretaryMini = secretaryVisible && !secretaryPage && typeof window.workbench?.getLiveIslandState === 'function'
  const shouldShowIsland = !hostIsland && snapshot.active
    && (secretaryVisible ? secretaryMini : snapshot.collapsed || !boundSessionVisible)

  useNativeSurfaceOverlay(shouldShowIsland, () => [islandRef.current])

  const announcePositionChange = useCallback((message: string) => {
    setLiveAnnouncement(message)
    if (liveAnnounceTimerRef.current !== null) {
      clearTimeout(liveAnnounceTimerRef.current)
    }
    liveAnnounceTimerRef.current = setTimeout(() => {
      liveAnnounceTimerRef.current = null
      setLiveAnnouncement('')
    }, 1000)
  }, [])

  useEffect(() => {
    return () => {
      if (liveAnnounceTimerRef.current !== null) {
        clearTimeout(liveAnnounceTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!shouldShowIsland) return
    const handleResize = () => {
      setScale(floatingIslandScale())
      if (!savedIslandPosition) return
      const next = clampIslandCoordinates(
        savedIslandPosition.left,
        savedIslandPosition.top,
        islandRef.current,
      )
      savedIslandPosition = next
      setCoords(next)
    }
    handleResize()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(handleResize)
    if (islandRef.current) observer?.observe(islandRef.current)
    window.addEventListener('resize', handleResize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', handleResize)
    }
  }, [shouldShowIsland])

  const adminModal = snapshot.pendingAdminPrompt ? (
    <LiveVoiceAdminElevationDialog prompt={snapshot.pendingAdminPrompt} />
  ) : null
  const conflictModal = snapshot.pendingConflictPrompt ? (
    <LiveVoiceCallConflictDialog
      prompt={snapshot.pendingConflictPrompt}
      onJumpToSession={onJumpToSession}
    />
  ) : null

  const secretaryWindow = secretaryVisible
    ? <SecretaryCallWindow key={snapshot.secretaryAttemptId ?? snapshot.sessionId} snapshot={snapshot}
        background={!secretaryPage} miniBar={secretaryMini} />
    : null
  if (!shouldShowIsland) {
    return (
      <>
        {adminModal}
        {conflictModal}
        {secretaryWindow}
      </>
    )
  }

  const commitIslandPosition = (left: number, top: number) => {
    const next = clampIslandCoordinates(left, top, islandRef.current)
    savedIslandPosition = next
    setCoords(next)
  }

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return
    const island = islandRef.current
    if (!island) return
    const rect = island.getBoundingClientRect()
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Ignore synthetic events in tests without pointer capture support.
    }
  }

  const handleDragPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    if (!drag.moved) {
      drag.moved = true
      setDragging(true)
    }
    commitIslandPosition(event.clientX - drag.offsetX, event.clientY - drag.offsetY)
  }

  const finishDragPointer = (event: ReactPointerEvent<HTMLElement>, fromJumpButton: boolean) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const didMove = drag.moved
    dragStateRef.current = null
    setDragging(false)
    if (didMove) {
      if (fromJumpButton) {
        suppressJumpClickRef.current = true
      }
      announcePositionChange(uiText('已移动实时语音悬浮条'))
    }
  }

  const handleGripKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 48 : 16
    let deltaX = 0
    let deltaY = 0
    let directionLabel = ''
    if (event.key === 'ArrowLeft') {
      deltaX = -step
      directionLabel = uiText('已向左移动实时语音悬浮条')
    } else if (event.key === 'ArrowRight') {
      deltaX = step
      directionLabel = uiText('已向右移动实时语音悬浮条')
    } else if (event.key === 'ArrowUp') {
      deltaY = -step
      directionLabel = uiText('已向上移动实时语音悬浮条')
    } else if (event.key === 'ArrowDown') {
      deltaY = step
      directionLabel = uiText('已向下移动实时语音悬浮条')
    } else {
      return
    }
    event.preventDefault()
    const island = islandRef.current
    const rect = island?.getBoundingClientRect()
    const baseLeft = coords?.left ?? rect?.left ?? 20
    const baseTop = coords?.top ?? rect?.top ?? 20
    commitIslandPosition(baseLeft + deltaX, baseTop + deltaY)
    announcePositionChange(directionLabel)
  }

  const { floor, energy } = resolveVoiceFloor(snapshot)
  const phase = snapshot.status === 'ready' ? 'listening' : snapshot.status
  const displayTitle = sessionTitle?.trim() || uiText('实时语音通话')
  const delegationBadge = resolveDelegationBadge(snapshot.delegatedTaskStatus, uiText)
  const durationText = snapshot.startedAt !== null ? formatCallDuration(snapshot.elapsedSeconds) : '0:00'
  const taskLabel = microphoneHint(snapshot, uiText) || delegationBadge?.islandLabel || (desktopLabel && uiText(desktopLabel))
  const visibleJumpTokens = [durationText, taskLabel].filter(Boolean).join(' · ')
  const actionSummary = boundSessionVisible
    ? uiText('展开通话面板')
    : `${uiText('返回通话会话')} · ${displayTitle}`
  const jumpActionLabel = `${visibleJumpTokens} · ${actionSummary}`

  const islandStyle: CSSProperties | undefined = coords
    ? {
        insetInlineEnd: 'auto',
        insetBlockEnd: 'auto',
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        margin: 0,
      }
    : undefined

  return (
    <>
      {adminModal}
      {conflictModal}
      {secretaryWindow}
      <aside
        ref={islandRef}
      className="hbs-live-island hbs-island-glass"
      aria-label={uiText('实时语音通话状态栏')}
      data-floor={floor}
      data-status={snapshot.status}
      data-dragging={dragging ? 'true' : undefined}
      data-custom-pos={coords ? 'true' : undefined}
      data-above-composer={!coords && aboveComposer ? 'true' : undefined}
      style={{ ...islandStyle, '--island-scale': scale } as CSSProperties}
    >
      <span className="hbs-visually-hidden" aria-live="polite">
        {liveAnnouncement}
      </span>

      <div className="hbs-live-island__peek" aria-hidden="true">
        <span>{boundSessionVisible ? uiText('展开实时语音') : displayTitle}</span>
      </div>

      <button
        type="button"
        className={`hbs-live-island__grip${dragging ? ' dragging' : ''}`}
        aria-label={uiText('拖动实时语音悬浮条，按方向键移动位置')}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={(ev) => finishDragPointer(ev, false)}
        onLostPointerCapture={(ev) => finishDragPointer(ev, false)}
        onKeyDown={handleGripKeyDown}
        onDoubleClick={() => {
          savedIslandPosition = null
          setCoords(null)
          announcePositionChange(uiText('已恢复实时语音悬浮条默认位置'))
        }}
      >
        <svg aria-hidden="true" width="10" height="12" viewBox="0 0 10 12" fill="currentColor">
          <circle cx="3" cy="2.5" r="1" />
          <circle cx="7" cy="2.5" r="1" />
          <circle cx="3" cy="6" r="1" />
          <circle cx="7" cy="6" r="1" />
          <circle cx="3" cy="9.5" r="1" />
          <circle cx="7" cy="9.5" r="1" />
        </svg>
      </button>

      <button
        type="button"
        className="hbs-live-island__jump"
        aria-label={jumpActionLabel}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={(ev) => finishDragPointer(ev, true)}
        onLostPointerCapture={(ev) => finishDragPointer(ev, true)}
        onClick={() => {
          if (suppressJumpClickRef.current) {
            suppressJumpClickRef.current = false
            return
          }
          setLiveVoiceCollapsed(false)
          if (!boundSessionVisible) {
            onJumpToSession(snapshot.sessionId)
          }
        }}
      >
        <span className="hbs-live-island__orb" data-status={snapshot.status} aria-hidden="true">
          {phase !== 'error' && <GroundcrawlMark phase={phase} energy={energy}
            muted={phase === 'listening' ? snapshot.muted : phase === 'speaking' && snapshot.speakerMuted} />}
          {delegationBadge && (
            <span
              className="hbs-live-island__orb-dot"
              data-tone={delegationBadge.tone}
            />
          )}
        </span>
        <span className="hbs-live-timer">{durationText}</span>
        {taskLabel && (
          <span
            className="hbs-live-island__task-tag"
            data-tone={delegationBadge?.tone ?? 'working'}
          >
            {taskLabel}
          </span>
        )}
      </button>

      <LiveVideoSelector snapshot={snapshot} compact />
      <button
        type="button"
        className="hbs-live-icon-btn hbs-live-island__btn"
        aria-label={uiText('麦克风静音')} data-hbs-tooltip={uiText('麦克风静音')}
        aria-pressed={snapshot.muted}
        disabled={snapshot.status === 'connecting' || snapshot.status === 'error' || snapshot.closingByAssistant}
        onClick={toggleLiveVoiceMicMute}
      >
        <MicSvg muted={snapshot.muted} />
      </button>

      <button
        type="button"
        className="hbs-live-island__end"
        aria-label={uiText('结束通话')} data-hbs-tooltip={uiText('结束通话')}
        onClick={() => {
          void hangupGlobalLiveVoiceCall()
        }}
      >
        <svg
          aria-hidden="true"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </button>
    </aside>
    </>
  )
}
