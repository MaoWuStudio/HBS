// SPDX-License-Identifier: MPL-2.0
import { isLocalLiveChannelId } from '@shared/contracts/voiceRouting'
import { isRealtimeChannel, realtimeModel, realtimePreset } from '@shared/providers/capabilities/realtimeVoice'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { useNavigate } from 'react-router-dom'
import { Camera, ChevronDown, ChevronRight, Copy, Info, Mic, Pencil, Play, RotateCcw, ShieldCheck, Square, Trash2, X } from 'lucide-react'
import {
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_LIVE_INTERACTION_REASONING_MODE,
  DEFAULT_LIVE_VIDEO_SHARE_POLICY,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOICE_CAMERA_DEVICE_ID,
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  GOOGLE_TTS_VOICES,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceVocabularyList,
  OPENAI_TTS_VOICES,
  resolveLiveInteractionReasoningMode,
  resolveLiveVideoSharePolicy,
  resolveVoiceRecognitionLanguage,
  type DictationRecordingItemDto,
  type DiscoveredModalityCatalogDto,
  type LiveInteractionReasoningMode,
  type LiveVideoSharePolicy,
  type ModalitySettingsSnapshotDto,
  type ModalitySettingsUpdatePayload,
  type VoiceMediaAccessState,
  type VoiceMediaPermissionsStatusDto,
  type VoiceRecognitionLanguage,
} from '@shared/contracts/modalityRouting'
import { resolveLiveVideoModelDisplay } from '@/features/agent/modalityRoutingBlocks'
import { BUILTIN_SETTINGS } from '@shared/settings/settingsRegistry'
import { useWorkbenchCommands, type WorkbenchCommandId } from '@/features/commands/workbenchCommands'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { listAudioMediaDevices, type AudioDeviceOption } from '@/features/voice/liveAudioBridge'
import {
  claimExclusiveVoicePlayback,
  registerExclusiveVoicePlaybackStopper,
} from '@/features/voice/liveVoiceRecordingPlayback'
import { publishVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import { startWavRecording, type ActiveWavRecording } from '@/features/voice/wavRecorder'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { VoiceDictationSettings } from './VoiceDictationSettings'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useI18n } from '@/i18n/I18nProvider'
import './VoiceSettingsSection.css'

function formatDurationClock(durationMs: number): string {
  const totalSec = Math.max(1, Math.round(durationMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/u, '')} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/u, '')} MB`
}

function base64ToBlobUrl(base64: string, mimeType: string): string {
  const bytes = Uint8Array.fromBase64(base64)
  const blob = new Blob([bytes], { type: mimeType || 'audio/wav' })
  return URL.createObjectURL(blob)
}

function splitVocabularyInput(raw: string): string[] {
  return raw
    .split(/[\n,，;；、]+/gu)
    .map((part) => part.trim())
    .filter(Boolean)
}

export function VoiceSettingsSection() {
  const uiText = usePrototypeText()
  const { t } = useI18n()
  const ui = usePrototypeUi()
  const navigate = useNavigate()
  const commands = useWorkbenchCommands()

  const micSelectId = useId()
  const langSelectId = useId()
  const cameraSelectId = useId()
  const videoSharePolicySelectId = useId()
  const interactionReasoningSelectId = useId()
  const dictTitleId = useId()
  const dictInputId = useId()

  const [modality, setModality] = useState<ModalitySettingsSnapshotDto | null>(null)
  const [discoveredCatalog, setDiscoveredCatalog] = useState<DiscoveredModalityCatalogDto | null>(null)
  const [devices, setDevices] = useState<readonly AudioDeviceOption[]>([
    { deviceId: 'default', label: uiText('系统默认') },
  ])
  const [cameraDevices, setCameraDevices] = useState<readonly AudioDeviceOption[]>([
    { deviceId: 'default', label: uiText('系统默认') },
  ])
  const [mediaPermissions, setMediaPermissions] = useState<VoiceMediaPermissionsStatusDto | null>(null)
  const [checkingPermissions, setCheckingPermissions] = useState(false)
  const [recordings, setRecordings] = useState<readonly DictationRecordingItemDto[]>([])
  const [recordingsTotalBytes, setRecordingsTotalBytes] = useState(0)
  const [unavailableCount, setUnavailableCount] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [capturingCommand, setCapturingCommand] = useState<WorkbenchCommandId | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // Microphone live level test state
  const [testingMic, setTestingMic] = useState(false)
  const [micLevel, setMicLevel] = useState(0)
  const activeMicTestRef = useRef<ActiveWavRecording | null>(null)

  // Camera preview test state
  const [testingCamera, setTestingCamera] = useState(false)
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null)
  const cameraStreamRef = useRef<MediaStream | null>(null)

  // Recent recordings playback & retranscription state
  const [playingId, setPlayingId] = useState<string | null>(null)
  const [retranscribingId, setRetranscribingId] = useState<string | null>(null)
  const [temporaryText, setTemporaryText] = useState<{ id: string; text: string } | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const audioObjectUrlRef = useRef<string | null>(null)

  // Dictionary modal state
  const [dictOpen, setDictOpen] = useState(false)
  const [dictInput, setDictInput] = useState('')
  const [dictError, setDictError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const lastCompositionEndRef = useRef<number | null>(null)

  useNativeSurfaceOverlay(dictOpen, () => [dialogRef.current])

  const stopAudioPlayback = useCallback(() => {
    if (audioRef.current) {
      try {
        audioRef.current.pause()
        audioRef.current.src = ''
      } catch {
        // Ignore teardown errors.
      }
      audioRef.current = null
    }
    if (audioObjectUrlRef.current) {
      try {
        URL.revokeObjectURL(audioObjectUrlRef.current)
      } catch {
        // Ignore revoke errors.
      }
      audioObjectUrlRef.current = null
    }
    setPlayingId(null)
  }, [])

  const stopMicTest = useCallback(() => {
    activeMicTestRef.current?.cancel()
    activeMicTestRef.current = null
    setTestingMic(false)
    setMicLevel(0)
  }, [])

  const stopCameraTest = useCallback(() => {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop())
    cameraStreamRef.current = null
    setCameraStream(null)
    setTestingCamera(false)
  }, [])

  useEffect(() => {
    const unregisterStopper = registerExclusiveVoicePlaybackStopper(stopAudioPlayback)
    return () => {
      unregisterStopper()
      stopAudioPlayback()
      stopMicTest()
      stopCameraTest()
    }
  }, [stopAudioPlayback, stopCameraTest, stopMicTest])

  const refreshMediaPermissions = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.voiceMediaPermissions !== 'function') {
      return
    }
    try {
      const status = await window.workbench.voiceMediaPermissions({ action: 'status' })
      setMediaPermissions(status)
    } catch {
      // Fault-isolated: do not block settings rendering if OS query fails.
    }
  }, [])

  const refreshDevices = useCallback(async () => {
    const listed = await listAudioMediaDevices(uiText)
    const normalizedInputs = listed.inputs.map((entry) =>
      entry.deviceId === 'default'
        ? { deviceId: 'default', label: uiText('系统默认') }
        : entry,
    )
    setDevices(
      normalizedInputs.length > 0
        ? normalizedInputs
        : [{ deviceId: 'default', label: uiText('系统默认') }],
    )
    try {
      const raw = (await navigator.mediaDevices?.enumerateDevices?.()) ?? []
      const cameras = raw
        .filter((d) => d.kind === 'videoinput' && d.deviceId)
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `${uiText('摄像头')} ${index + 1}`,
        }))
      setCameraDevices([{ deviceId: 'default', label: uiText('系统默认') }, ...cameras])
    } catch {
      setCameraDevices([{ deviceId: 'default', label: uiText('系统默认') }])
    }
  }, [uiText])

  const refreshRecordings = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.listDictationRecordings !== 'function') {
      return
    }
    try {
      const res = await window.workbench.listDictationRecordings()
      if (res.ok) {
        setRecordings(res.items)
        setRecordingsTotalBytes(res.totalBytes)
        setUnavailableCount(res.unavailableCount ?? 0)
      }
    } catch {
      // Fault-isolated: do not block main voice settings if cache listing fails.
    }
  }, [])

  const refreshAll = useCallback(async () => {
    try {
      if (typeof window !== 'undefined' && typeof window.workbench?.getModalitySettings === 'function') {
        const [snap, catalog] = await Promise.all([
          window.workbench.getModalitySettings(),
          typeof window.workbench.discoverModalityCatalog === 'function'
            ? window.workbench.discoverModalityCatalog().catch(() => null)
            : Promise.resolve(null),
        ])
        setModality(snap)
        if (catalog) setDiscoveredCatalog(catalog)
        if (snap?.voice) {
          publishVoicePersonalPreferences(snap.voice)
        }
      }
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void refreshAll()
    void refreshDevices()
    void refreshMediaPermissions()
    void refreshRecordings()

    const stopSettings = window.workbench?.onSettingsChanged?.((event) => {
      if (event.keys.some((key) => key.startsWith('voice.'))) {
        void refreshAll()
      }
    })
    const onDeviceChange = () => {
      void refreshDevices()
      void refreshMediaPermissions()
    }
    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.addEventListener === 'function') {
      navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)
    }
    return () => {
      stopSettings?.()
      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.removeEventListener === 'function') {
        navigator.mediaDevices?.removeEventListener('devicechange', onDeviceChange)
      }
    }
  }, [refreshAll, refreshDevices, refreshMediaPermissions, refreshRecordings])

  // Shortcut capture handler
  useEffect(() => {
    if (!capturingCommand) return
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'Escape') {
        setCapturingCommand(null)
        return
      }
      if (['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return
      const nextBinding = event.key === 'Backspace' || event.key === 'Delete'
        ? ''
        : [
            event.ctrlKey || event.metaKey ? 'Ctrl' : '',
            event.altKey ? 'Alt' : '',
            event.shiftKey ? 'Shift' : '',
            event.key === '+' ? 'Plus' : event.key.length === 1 ? event.key.toUpperCase() : event.key,
          ].filter(Boolean).join('+')
      try {
        commands.setBinding(capturingCommand, nextBinding)
        setCapturingCommand(null)
      } catch (failure) {
        ui.notify(String(failure), 'error')
      }
    }
    document.addEventListener('keydown', onCaptureKeyDown, true)
    return () => document.removeEventListener('keydown', onCaptureKeyDown, true)
  }, [capturingCommand, commands, ui])

  // Native <dialog> open/close synchronization & progressive-enhancement light dismiss
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const onClose = () => {
      dialog.returnValue = ''
      setDictOpen(false)
    }
    dialog.addEventListener('close', onClose)

    let cleanupFallback: (() => void) | undefined
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false
      const isOutside = (e: PointerEvent) => {
        const rect = dialog.getBoundingClientRect()
        return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom
      }
      const onPointerDown = (e: PointerEvent) => {
        if (!dialog.open) return
        pressedOutside = isOutside(e)
      }
      const onPointerUp = (e: PointerEvent) => {
        if (!dialog.open) return
        if (pressedOutside && isOutside(e)) dialog.close()
        pressedOutside = false
      }
      dialog.addEventListener('pointerdown', onPointerDown)
      dialog.addEventListener('pointerup', onPointerUp)
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown)
        dialog.removeEventListener('pointerup', onPointerUp)
      }
    }

    return () => {
      dialog.removeEventListener('close', onClose)
      cleanupFallback?.()
    }
  }, [])

  const openDictionaryModal = () => {
    const dialog = dialogRef.current
    setDictError(null)
    setDictOpen(true)
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
  }

  const closeDictionaryModal = () => {
    const dialog = dialogRef.current
    if (dialog?.open) {
      if (typeof dialog.close === 'function') {
        dialog.close()
      } else {
        dialog.removeAttribute('open')
      }
    }
    setDictError(null)
    setDictOpen(false)
  }

  const updateVoiceSettings = useCallback(async (patch: ModalitySettingsUpdatePayload['voice']): Promise<boolean> => {
    if (!patch || busy) return false
    setBusy(true)
    setError(null)
    setDictError(null)
    try {
      const updated = await window.workbench.setModalitySettings({ voice: patch })
      setModality(updated)
      if (updated?.voice) {
        publishVoicePersonalPreferences(updated.voice)
      }
      return true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      if (dictOpen) {
        setDictError(message)
      }
      return false
    } finally {
      setBusy(false)
    }
  }, [busy, dictOpen])

  const voice = modality?.voice
  const selectedMicId = normalizeVoiceMicrophoneDeviceId(
    voice?.microphoneDeviceId,
    DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  )
  const selectedCameraId = normalizeVoiceMicrophoneDeviceId(
    voice?.cameraDeviceId,
    DEFAULT_VOICE_CAMERA_DEVICE_ID,
  )
  const selectedVideoSharePolicy = resolveLiveVideoSharePolicy(
    voice?.live?.videoSharePolicy,
    DEFAULT_LIVE_VIDEO_SHARE_POLICY,
  )
  const selectedInteractionReasoningMode = resolveLiveInteractionReasoningMode(
    voice?.live?.interactionReasoningMode,
    DEFAULT_LIVE_INTERACTION_REASONING_MODE,
  )
  const interactionReasoningTooltip = uiText(
    '跟随会话：沿用当前会话的推理档位，不中途改写思考参数，确保 OpenAI、Anthropic 等渠道的前缀缓存（Prompt Cache）稳定命中。自动限高：仅在共享画面执行即时点击或按键且会话处于高推理档位时自动降档提速（中、低档不变）。固定低推理：画面即时操控统一使用低推理追求更低首动延迟，但跨档位切换可能触发前缀缓存重算。',
  )
  const selectedLanguage = resolveVoiceRecognitionLanguage(
    voice?.speechToText.recognitionLanguage,
    DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  )
  const dictationBufferEnabled = voice?.speechToText.dictationBufferEnabled !== false
  const vocabulary = useMemo(
    () => normalizeVoiceVocabularyList(voice?.speechToText.vocabulary),
    [voice?.speechToText.vocabulary],
  )

  const micOptions = useMemo(() => {
    const hasSelected = devices.some((d) => d.deviceId === selectedMicId)
    if (hasSelected) return devices
    return [
      ...devices,
      {
        deviceId: selectedMicId,
        label: `${selectedMicId} · ${uiText('未连接')}`,
      },
    ]
  }, [devices, selectedMicId, uiText])

  const cameraOptions = useMemo(() => {
    const hasSelected = cameraDevices.some((d) => d.deviceId === selectedCameraId)
    if (hasSelected) return cameraDevices
    return [
      ...cameraDevices,
      {
        deviceId: selectedCameraId,
        label: `${selectedCameraId} · ${uiText('未连接')}`,
      },
    ]
  }, [cameraDevices, selectedCameraId, uiText])

  const liveVideoDisplay = useMemo(
    () => resolveLiveVideoModelDisplay(modality, discoveredCatalog, uiText),
    [discoveredCatalog, modality, uiText],
  )

  const permissionStatusLabel = (state: VoiceMediaAccessState | undefined): string => {
    if (state === 'granted') return uiText('已授权')
    if (state === 'denied' || state === 'restricted') return uiText('未授权')
    if (state === 'not-determined') return uiText('待授权')
    return uiText('待检测')
  }

  const permissionStatusTone = (state: VoiceMediaAccessState | undefined): 'ok' | 'warn' | 'muted' => {
    if (state === 'granted') return 'ok'
    if (state === 'denied' || state === 'restricted') return 'warn'
    return 'muted'
  }

  const handleRequestMediaPermissions = async () => {
    if (checkingPermissions) return
    setCheckingPermissions(true)
    setError(null)
    try {
      const api = window.workbench?.voiceMediaPermissions
      if (typeof api === 'function') {
        await api({ action: 'request', media: 'microphone' }).catch(() => null)
        await api({ action: 'request', media: 'camera' }).catch(() => null)
        await api({ action: 'arm-camera-preview' }).catch(() => null)
      }
      if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
        const videoStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false }).catch(() => null)
        videoStream?.getTracks().forEach((track) => track.stop())
      }
      await refreshMediaPermissions()
      await refreshDevices()
      ui.notify(uiText('已刷新设备与画面采集权限状态。'), 'info')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingPermissions(false)
    }
  }

  const handleOpenSystemPrivacySettings = () => {
    const api = window.workbench?.voiceMediaPermissions
    if (typeof api !== 'function') return
    const targetMedia = mediaPermissions?.camera === 'denied' || mediaPermissions?.camera === 'restricted'
      ? 'camera'
      : mediaPermissions?.microphone === 'denied' || mediaPermissions?.microphone === 'restricted'
        ? 'microphone'
        : mediaPermissions?.screen === 'denied' || mediaPermissions?.screen === 'restricted'
          ? 'screen'
          : 'camera'
    void api({ action: 'open-system-settings', media: targetMedia }).catch(() => {})
  }

  const handleToggleCameraTest = async () => {
    if (testingCamera) {
      stopCameraTest()
      return
    }
    setError(null)
    try {
      await window.workbench?.voiceMediaPermissions?.({ action: 'arm-camera-preview' })
      const stream = await navigator.mediaDevices.getUserMedia({
        video: selectedCameraId === DEFAULT_VOICE_CAMERA_DEVICE_ID ? true : { deviceId: { exact: selectedCameraId } },
        audio: false,
      })
      cameraStreamRef.current?.getTracks().forEach((track) => track.stop())
      cameraStreamRef.current = stream
      setCameraStream(stream)
      setTestingCamera(true)
      void refreshDevices()
      void refreshMediaPermissions()
    } catch (err) {
      stopCameraTest()
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSelectCamera = (nextDeviceId: string) => {
    const wasTesting = testingCamera
    void updateVoiceSettings({
      cameraDeviceId: nextDeviceId === DEFAULT_VOICE_CAMERA_DEVICE_ID ? null : nextDeviceId,
    }).then(async (saved) => {
      if (!saved || !wasTesting) return
      try {
        await window.workbench?.voiceMediaPermissions?.({ action: 'arm-camera-preview' })
        const stream = await navigator.mediaDevices.getUserMedia({
          video: nextDeviceId === DEFAULT_VOICE_CAMERA_DEVICE_ID ? true : { deviceId: { exact: nextDeviceId } },
          audio: false,
        })
        cameraStreamRef.current?.getTracks().forEach((track) => track.stop())
        cameraStreamRef.current = stream
        setCameraStream(stream)
        setTestingCamera(true)
      } catch (err) {
        stopCameraTest()
        setError(err instanceof Error ? err.message : String(err))
      }
    })
  }

  const liveSummary = useMemo(() => {
    const live = voice?.live
    const execution = live?.execution ?? 'auto'
    if (execution === 'off') {
      return { off: true, label: uiText('已关闭') }
    }
    if (isLocalLiveChannelId(execution)) {
      return { off: false, label: live?.localRoutes?.[execution]?.model ?? voice?.channels[execution]?.localLiveModel ?? execution }
    }
    if (isRealtimeChannel(execution)) {
      const id = realtimePreset(execution, live)
      return { off: false, label: realtimeModel(execution, id)?.label ?? id }
    }
    if (execution === 'auto' && (voice?.channels.doubao_voice?.supportsLiveVoice || voice?.channels.qwen?.supportsLiveVoice || voice?.channels.xai?.supportsLiveVoice)) {
      return { off: false, label: uiText('自动跟随会话渠道') }
    }
    const onlyMuse = execution === 'auto' && voice?.channels.meta_muse?.supportsLiveVoice
      && ![voice.channels['google-vertex'], voice.channels.google, voice.channels.openai].some(channel =>
        channel?.hasEnabledApiKey && channel.supportsLiveVoice)
    if (execution === 'meta_muse' || onlyMuse) return { off: false, label: 'Meta Muse · Jade' }
    const useOpenAi = execution === 'openai'
      || (execution === 'auto'
        && !voice?.channels['google-vertex']?.hasEnabledApiKey
        && !voice?.channels.google?.hasEnabledApiKey
        && Boolean(voice?.channels.openai?.hasEnabledApiKey))
    const rawVoiceId = useOpenAi
      ? (live?.openaiVoice ?? voice?.textToSpeech.openaiVoice ?? DEFAULT_OPENAI_TTS_VOICE)
      : (live?.googleVoice ?? voice?.textToSpeech.googleVoice ?? DEFAULT_GOOGLE_TTS_VOICE)
    const catalog = useOpenAi ? OPENAI_TTS_VOICES : GOOGLE_TTS_VOICES
    const matched = catalog.find((item) => item.id.toLowerCase() === rawVoiceId.toLowerCase())
    return {
      off: false,
      label: matched?.label ?? rawVoiceId,
    }
  }, [uiText, voice])

  const handleToggleMicTest = async () => {
    if (testingMic) {
      stopMicTest()
      return
    }
    setError(null)
    try {
      const rec = await startWavRecording({
        deviceId: selectedMicId,
        onLevel: (rms) => setMicLevel(Math.min(1, Math.max(0, rms))),
      })
      activeMicTestRef.current = rec
      setTestingMic(true)
      void refreshDevices()
    } catch (err) {
      stopMicTest()
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSelectMic = (nextDeviceId: string) => {
    const wasTesting = testingMic
    void updateVoiceSettings({
      microphoneDeviceId: nextDeviceId === DEFAULT_VOICE_MICROPHONE_DEVICE_ID ? null : nextDeviceId,
    }).then(async (saved) => {
      if (!saved || !wasTesting) return
      try {
        const rec = await startWavRecording({
          deviceId: nextDeviceId,
          onLevel: (rms) => setMicLevel(Math.min(1, Math.max(0, rms))),
        })
        activeMicTestRef.current?.cancel()
        activeMicTestRef.current = rec
        setTestingMic(true)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    })
  }

  const handlePlayRecording = async (item: DictationRecordingItemDto) => {
    if (playingId === item.id) {
      stopAudioPlayback()
      return
    }
    stopAudioPlayback()
    claimExclusiveVoicePlayback()
    try {
      const loaded = await window.workbench.loadDictationRecording({ id: item.id })
      if (!loaded.ok || !loaded.found || !loaded.audioBase64) {
        ui.notify(loaded.error ?? uiText('本地录音文件已不存在。'), 'error')
        void refreshRecordings()
        return
      }
      const objectUrl = base64ToBlobUrl(loaded.audioBase64, loaded.mimeType ?? item.mimeType)
      const audio = new Audio(objectUrl)
      audioObjectUrlRef.current = objectUrl
      audioRef.current = audio
      setPlayingId(item.id)
      audio.onended = () => stopAudioPlayback()
      audio.onerror = () => {
        stopAudioPlayback()
        ui.notify(uiText('音频播放失败。'), 'error')
      }
      await audio.play()
    } catch (err) {
      stopAudioPlayback()
      ui.notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleRetranscribe = async (item: DictationRecordingItemDto) => {
    if (retranscribingId) return
    setTemporaryText(null)
    setRetranscribingId(item.id)
    try {
      const res = await window.workbench.retranscribeDictationRecording({ id: item.id })
      await refreshRecordings()
      if (!res.ok) {
        ui.notify(res.error ?? uiText('重新转写失败。'), 'error')
        return
      }
      if (!res.text.trim()) {
        ui.notify(uiText('未识别到清晰语音内容。'), 'info')
        return
      }
      if (res.temporary) setTemporaryText({ id: item.id, text: res.text })
      ui.notify(res.temporary ? uiText('本次重转写仅临时显示。') : uiText('重新转写完成。'), 'info')
    } catch (err) {
      ui.notify(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setRetranscribingId(null)
    }
  }

  const handleCopyTranscript = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      ui.notify(uiText('已复制转写文本。'), 'info')
    } catch {
      ui.notify(uiText('复制失败，请检查剪贴板权限。'), 'error')
    }
  }

  const handleDeleteRecording = async (id: string) => {
    if (temporaryText?.id === id) setTemporaryText(null)
    if (playingId === id) stopAudioPlayback()
    try {
      const res = await window.workbench.deleteDictationRecording({ id })
      if (!res.ok) {
        ui.notify(res.error ?? uiText('删除录音失败。'), 'error')
        return
      }
      await refreshRecordings()
    } catch (err) {
      ui.notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const handleClearAllRecordings = async () => {
    const confirmed = await ui.confirm({
      title: uiText('清空最近录音'),
      body: uiText('将永久删除此设备上暂存的全部本地听写录音，已发送到会话中的消息不受影响。'),
      label: uiText('清空'),
    })
    if (!confirmed) return
    setTemporaryText(null)
    stopAudioPlayback()
    try {
      const res = await window.workbench.deleteDictationRecording({ all: true })
      if (!res.ok) {
        ui.notify(res.error ?? uiText('清空录音失败。'), 'error')
        return
      }
      await refreshRecordings()
    } catch (err) {
      ui.notify(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const commitAddVocabularyTerms = () => {
    const additions = splitVocabularyInput(dictInput)
    if (additions.length === 0) return
    const merged = normalizeVoiceVocabularyList([...vocabulary, ...additions])
    void updateVoiceSettings({
      speechToText: { vocabulary: merged },
    }).then((saved) => {
      if (saved) setDictInput('')
    })
  }

  const handleDictFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    commitAddVocabularyTerms()
  }

  const handleDictInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return
      }
      if (
        lastCompositionEndRef.current !== null
        && Math.abs(event.timeStamp - lastCompositionEndRef.current) < 50
      ) {
        return
      }
      commitAddVocabularyTerms()
    }
  }

  const handleRemoveTerm = (termToRemove: string) => {
    const next = vocabulary.filter((item) => item !== termToRemove)
    void updateVoiceSettings({
      speechToText: { vocabulary: next },
    })
  }

  const handleClearDictionary = async () => {
    if (vocabulary.length === 0) return
    const confirmed = await ui.confirm({
      title: uiText('清空语音词典'),
      body: uiText('确定清空全部自定义语音词条吗？'),
      label: uiText('清空'),
    })
    if (!confirmed) return
    void updateVoiceSettings({
      speechToText: { vocabulary: [] },
    })
  }

  const holdBinding = commands.binding('composer.dictate-hold')
  const toggleBinding = commands.binding('composer.dictate-toggle')
  const liveCallBinding = commands.binding('voice.live-call')
  const showClickDictateRow = advancedOpen || Boolean(toggleBinding)
  const languageOptions = BUILTIN_SETTINGS['voice.recognitionLanguage'].options

  const renderShortcutControl = (commandId: WorkbenchCommandId, currentBinding: string, ariaLabel: string) => {
    const capturing = capturingCommand === commandId
    return (
      <div className="hbs-voice-row-right">
        <button
          type="button"
          className="hbs-voice-hotkey-btn"
          data-capturing={capturing ? 'true' : 'false'}
          data-empty={!currentBinding ? 'true' : 'false'}
          aria-label={ariaLabel}
          onClick={() => setCapturingCommand(capturing ? null : commandId)}
        >
          <span>{capturing ? uiText('按下新组合…') : currentBinding || uiText('关闭')}</span>
          <Pencil size={12} aria-hidden="true" />
        </button>
        {currentBinding && !capturing && (
          <button
            type="button"
            className="hbs-voice-mini-btn"
            aria-label={`${ariaLabel} · ${uiText('关闭')}`}
            onClick={() => commands.setBinding(commandId, '')}
          >
            {uiText('关闭')}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="hbs-voice-settings">
      {error && <div role="alert" className="hbs-voice-error-banner">{error}</div>}

      {/* 1. 常规 */}
      <section className="hbs-voice-group" aria-label={uiText('常规')}>
        <div className="hbs-voice-group-head">
          <span className="hbs-voice-group-title">{uiText('常规')}</span>
        </div>
        <div className="hbs-voice-card">
          <div className="hbs-voice-row" data-setting-key="voice.microphoneDeviceId" tabIndex={-1}>
            <div className="hbs-voice-row-main">
              <label htmlFor={micSelectId} className="hbs-voice-row-label">
                {uiText('麦克风')}
              </label>
              <span className="hbs-voice-row-desc">
                {uiText('用于实时语音通话和语音听写的输入设备')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button
                type="button"
                className="hbs-voice-btn"
                onClick={() => { void handleToggleMicTest() }}
              >
                <Mic size={13} aria-hidden="true" />
                <span>{testingMic ? uiText('停止检测') : uiText('检测输入')}</span>
              </button>
              <ThemedSelect
                id={micSelectId}
                className="hbs-voice-select"
                value={selectedMicId}
                disabled={busy || !modality}
                onChange={(event) => handleSelectMic(event.currentTarget.value)}
              >
                {micOptions.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </option>
                ))}
              </ThemedSelect>
            </div>
          </div>
          {testingMic && (
            <div className="hbs-voice-mic-meter" role="status" aria-live="polite">
              <span className="hbs-voice-mic-meter-label">{uiText('输入电平')}</span>
              <div className="hbs-voice-mic-meter-track">
                <div
                  className="hbs-voice-mic-meter-fill"
                  style={{ width: `${Math.round(micLevel * 100)}%` }}
                />
              </div>
              <span className="hbs-voice-mic-meter-label">{`${Math.round(micLevel * 100)}%`}</span>
            </div>
          )}

          <div className="hbs-voice-row" data-setting-key="voice.recognitionLanguage" tabIndex={-1}>
            <div className="hbs-voice-row-main">
              <label htmlFor={langSelectId} className="hbs-voice-row-label">
                {uiText('识别语言')}
              </label>
              <span className="hbs-voice-row-desc">
                {uiText('语音听写默认优先识别的语言；自动检测适合中英混说')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <ThemedSelect
                id={langSelectId}
                className="hbs-voice-select"
                value={selectedLanguage}
                disabled={busy || !modality}
                onChange={(event) => {
                  void updateVoiceSettings({
                    speechToText: { recognitionLanguage: event.currentTarget.value as VoiceRecognitionLanguage },
                  })
                }}
              >
                {languageOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {uiText(option.label)}
                  </option>
                ))}
              </ThemedSelect>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('设备与画面权限')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('检查麦克风、摄像头与屏幕采集权限；如系统已拒绝可一键打开系统隐私设置')}
              </span>
              <div className="hbs-voice-perm-pills">
                <span className="hbs-voice-perm-pill" data-tone={permissionStatusTone(mediaPermissions?.microphone)}>
                  <i />{uiText('麦克风')} · {permissionStatusLabel(mediaPermissions?.microphone)}
                </span>
                <span className="hbs-voice-perm-pill" data-tone={permissionStatusTone(mediaPermissions?.camera)}>
                  <i />{uiText('摄像头')} · {permissionStatusLabel(mediaPermissions?.camera)}
                </span>
                <span className="hbs-voice-perm-pill" data-tone={permissionStatusTone(mediaPermissions?.screen)}>
                  <i />{uiText('屏幕采集')} · {permissionStatusLabel(mediaPermissions?.screen)}
                </span>
              </div>
            </div>
            <div className="hbs-voice-row-right">
              <button
                type="button"
                className="hbs-voice-btn"
                disabled={checkingPermissions}
                onClick={() => { void handleRequestMediaPermissions() }}
              >
                <ShieldCheck size={13} aria-hidden="true" />
                <span>{checkingPermissions ? uiText('检测中…') : uiText('检测并授权')}</span>
              </button>
              {typeof window !== 'undefined' && typeof window.workbench?.voiceMediaPermissions === 'function' && (
                <button
                  type="button"
                  className="hbs-voice-btn"
                  onClick={handleOpenSystemPrivacySettings}
                >
                  <span>{uiText('系统隐私设置')}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 2. 实时语音通话 */}
      <section className="hbs-voice-group" aria-label={uiText('实时语音通话')}>
        <div className="hbs-voice-group-head">
          <span className="hbs-voice-group-title">{uiText('实时语音通话')}</span>
        </div>
        <div className="hbs-voice-card">
          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('默认通话音色')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('选择用于新实时语音通话的音色与渠道路由')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <span className="hbs-voice-persona-pill">
                <span className="hbs-voice-persona-dot" data-off={liveSummary.off ? 'true' : 'false'} />
                <span>{liveSummary.label}</span>
              </span>
              <button
                type="button"
                className="hbs-voice-link-btn"
                onClick={() => navigate('/agent?section=route&tab=voice')}
              >
                <span>{uiText('路由与音色 ›')}</span>
              </button>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <label htmlFor={cameraSelectId} className="hbs-voice-row-label">
                {uiText('摄像头')}
              </label>
              <span className="hbs-voice-row-desc">
                {uiText('用于实时通话画面共享的默认摄像头设备')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button
                type="button"
                className="hbs-voice-btn"
                onClick={() => { void handleToggleCameraTest() }}
              >
                <Camera size={13} aria-hidden="true" />
                <span>{testingCamera ? uiText('停止预览') : uiText('检测画面')}</span>
              </button>
              <ThemedSelect
                id={cameraSelectId}
                className="hbs-voice-select"
                value={selectedCameraId}
                disabled={busy || !modality}
                onChange={(event) => handleSelectCamera(event.currentTarget.value)}
              >
                {cameraOptions.map((device) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label}
                  </option>
                ))}
              </ThemedSelect>
            </div>
          </div>
          {testingCamera && cameraStream && (
            <div className="hbs-voice-camera-preview">
              <video
                muted
                autoPlay
                playsInline
                aria-label={uiText('摄像头预览')}
                ref={(el) => { if (el) el.srcObject = cameraStream }}
              />
            </div>
          )}

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('实时画面模型')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('开启桌面或摄像头共享时使用的支持实时画面输入的 Live 模型')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <span className="hbs-voice-persona-pill">
                <span
                  className="hbs-voice-persona-dot"
                  data-off={liveVideoDisplay.off || liveVideoDisplay.savedNotEnabled ? 'true' : 'false'}
                />
                <span>{liveVideoDisplay.chosen.label}</span>
              </span>
              <button
                type="button"
                className="hbs-voice-link-btn"
                onClick={() => navigate(liveVideoDisplay.savedNotEnabled ? '/agent?section=models' : '/agent?section=route&tab=voice')}
              >
                <span>{uiText(liveVideoDisplay.savedNotEnabled ? '去「模型与渠道」›' : '前往语音能力路由 ›')}</span>
              </button>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <label htmlFor={videoSharePolicySelectId} className="hbs-voice-row-label">
                {uiText('画面共享确认')}
              </label>
              <span className="hbs-voice-row-desc">
                {uiText('控制点击实时画面按钮时是否先弹出快速同意授权提示')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <ThemedSelect
                id={videoSharePolicySelectId}
                className="hbs-voice-select"
                value={selectedVideoSharePolicy}
                disabled={busy || !modality}
                onChange={(event) => {
                  void updateVoiceSettings({
                    live: { videoSharePolicy: event.currentTarget.value as LiveVideoSharePolicy },
                  })
                }}
              >
                <option value="ask_per_call">{uiText('每次通话首次确认（推荐）')}</option>
                <option value="always_ask">{uiText('每次共享前确认')}</option>
                <option value="always_allow">{uiText('始终允许（一键直享）')}</option>
              </ThemedSelect>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('允许语音指令直接开启画面共享')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('默认关闭，语音请求共享画面时需点击一次确认。开启后，当前通话中明确要求共享或切换画面即可直接开启。')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button type="button" role="switch" className="hbs-voice-toggle"
                aria-label={uiText('允许语音指令直接开启画面共享')}
                data-hbs-tooltip={uiText('仅适用于通话中的语音指令。共享整屏也会授权本会话使用该显示器。')}
                aria-checked={voice?.live?.voiceAutoStartVideo === true}
                disabled={busy || !modality}
                onClick={() => { void updateVoiceSettings({ live: { voiceAutoStartVideo: !voice?.live?.voiceAutoStartVideo } }) }}>
                <span className="hbs-voice-toggle-thumb" />
              </button>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <label htmlFor={interactionReasoningSelectId} className="hbs-voice-row-label">
                {uiText('实时交互推理策略')}
              </label>
              <span className="hbs-voice-row-desc">
                {uiText('控制共享实时画面期间委派即时点击、按键等操作时的后台推理档位')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button
                type="button"
                className="hbs-voice-subtle-btn"
                aria-label={uiText('实时交互推理策略说明')}
                data-hbs-tooltip={interactionReasoningTooltip}
                data-hbs-tooltip-placement="top"
              >
                <Info size={14} aria-hidden="true" />
              </button>
              <ThemedSelect
                id={interactionReasoningSelectId}
                className="hbs-voice-select"
                value={selectedInteractionReasoningMode}
                disabled={busy || !modality}
                onChange={(event) => {
                  void updateVoiceSettings({
                    live: { interactionReasoningMode: event.currentTarget.value as LiveInteractionReasoningMode },
                  })
                }}
              >
                <option value="inherit">{uiText('跟随会话（默认，保缓存）')}</option>
                <option value="strict">{t('prototype.voice.interactionReasoningStrict')}</option>
                <option value="adaptive_high">{uiText('自动限高（仅高推理降档）')}</option>
                <option value="low">{uiText('固定低推理（低延迟优先）')}</option>
              </ThemedSelect>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('本地录制通话共享画面')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('开启后，实时通话期间共享的屏幕或摄像头画面将以低码率分段缓存在本地，便于功能复查与问题复现（默认关闭）')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button type="button" role="switch" className="hbs-voice-toggle"
                aria-label={uiText('本地录制通话共享画面')}
                aria-checked={voice?.live?.recordVideo === true}
                disabled={busy || !modality}
                onClick={() => { void updateVoiceSettings({ live: { recordVideo: !voice?.live?.recordVideo } }) }}>
                <span className="hbs-voice-toggle-thumb" />
              </button>
            </div>
          </div>

          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('实时通话热键')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('在工作台任意位置启动或挂断实时语音通话')}
              </span>
            </div>
            {renderShortcutControl('voice.live-call', liveCallBinding, uiText('实时通话热键'))}
          </div>
        </div>
      </section>

      {/* 3. 听写 */}
      <section className="hbs-voice-group" aria-label={uiText('听写')}>
        <div className="hbs-voice-group-head">
          <span className="hbs-voice-group-title">{uiText('听写')}</span>
        </div>

        {/* 快捷键卡片 */}
        <div className="hbs-voice-card">
          <div className="hbs-voice-row">
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('听写快捷键')}</span>
              <span className="hbs-voice-row-desc">
                {uiText('按住即可进行听写，松开结束识别；或连按两次启用免提模式')}
              </span>
              <button
                type="button"
                className="hbs-voice-subtle-btn"
                aria-expanded={showClickDictateRow}
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                <span>{uiText('高级')}</span>
                {showClickDictateRow ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              </button>
            </div>
            {renderShortcutControl('composer.dictate-hold', holdBinding, uiText('听写快捷键'))}
          </div>

          {showClickDictateRow && (
            <div className="hbs-voice-row">
              <div className="hbs-voice-row-main">
                <span className="hbs-voice-row-label">{uiText('单击快捷键')}</span>
                <span className="hbs-voice-row-desc">
                  {uiText('按一次开始听写，再按一次结束识别')}
                </span>
              </div>
              {renderShortcutControl('composer.dictate-toggle', toggleBinding, uiText('单击快捷键'))}
            </div>
          )}
        </div>

        {voice && <VoiceDictationSettings policy={voice.speechToText.dictationPolicy}
          busy={busy} streaming={voice.speechToText.effectiveStreaming === true}
          save={(dictationPolicy, previousDictationPolicy) => updateVoiceSettings({
            speechToText: { dictationPolicy, previousDictationPolicy },
          })} />}

        {/* 最近录音卡片 */}
        <div className="hbs-voice-card">
          <div className="hbs-voice-row" data-setting-key="voice.dictationBufferEnabled" tabIndex={-1}>
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('最近录音')}</span>
              <span className="hbs-voice-row-desc">
                {!dictationBufferEnabled
                  ? uiText('已停止保存。现有录音仍可试听或临时重转写。')
                  : recordings.length > 0
                  ? uiText('你最近的 20 段录音会保存在此设备上 · 当前 {{count}} 段（{{size}}）', {
                      count: String(recordings.length),
                      size: formatByteSize(recordingsTotalBytes),
                    })
                  : uiText('你最近的 20 段录音会保存在此设备上，识别失败时可随时重新转写')}
              </span>
              {unavailableCount > 0 && <span className="hbs-voice-row-desc">
                {uiText('另有 {{count}} 段归属已变化，无法读取，清空时将一起删除。', { count: String(unavailableCount) })}
              </span>}
            </div>
            <div className="hbs-voice-row-right">
              {(recordings.length > 0 || unavailableCount > 0) && (
                <button
                  type="button"
                  className="hbs-voice-btn"
                  data-variant="danger"
                  onClick={() => { void handleClearAllRecordings() }}
                >
                  {uiText('清空')}
                </button>
              )}
              <button
                type="button"
                role="switch"
                className="hbs-voice-toggle"
                aria-label={uiText('最近录音')}
                aria-checked={dictationBufferEnabled}
                disabled={busy || !modality}
                onClick={() => {
                  void updateVoiceSettings({
                    speechToText: { dictationBufferEnabled: !dictationBufferEnabled },
                  })
                }}
              >
                <span className="hbs-voice-toggle-thumb" />
              </button>
            </div>
          </div>

          {recordings.length > 0 && (
            <div className="hbs-voice-recordings-panel">
              {recordings.map((item) => {
                const isPlaying = playingId === item.id
                const isRetranscribing = retranscribingId === item.id
                const temporary = temporaryText?.id === item.id ? temporaryText.text : undefined
                const transcript = temporary ?? item.transcript
                return (
                  <div key={item.id} className="hbs-voice-recording-item">
                    <div className="hbs-voice-recording-top">
                      <div className="hbs-voice-recording-meta">
                        <span>{new Date(item.createdAt).toLocaleString()}</span>
                        <span>·</span>
                        <span>{formatDurationClock(item.durationMs)}</span>
                        <span>·</span>
                        <span>{formatByteSize(item.byteLength)}</span>
                        <span className="hbs-voice-recording-badge" data-status={item.status}>
                          {item.status === 'failed'
                            ? uiText('识别失败')
                            : item.status === 'transcribed'
                              ? uiText('已转写')
                              : uiText('已暂存')}
                        </span>
                      </div>
                      <div className="hbs-voice-recording-actions">
                        <button
                          type="button"
                          className="hbs-voice-mini-btn"
                          onClick={() => { void handlePlayRecording(item) }}
                        >
                          {isPlaying ? <Square size={11} aria-hidden="true" /> : <Play size={11} aria-hidden="true" />}
                          <span>{isPlaying ? uiText('停止') : uiText('试听')}</span>
                        </button>
                        <button
                          type="button"
                          className="hbs-voice-mini-btn"
                          disabled={Boolean(retranscribingId)}
                          onClick={() => { void handleRetranscribe(item) }}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                          <span>{isRetranscribing ? uiText('转写中…') : uiText('重转写')}</span>
                        </button>
                        {transcript && (
                          <button
                            type="button"
                            className="hbs-voice-mini-btn"
                            onClick={() => { void handleCopyTranscript(transcript) }}
                          >
                            <Copy size={11} aria-hidden="true" />
                            <span>{uiText('复制')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="hbs-voice-mini-btn"
                          data-danger="true"
                          aria-label={uiText('删除此段录音')}
                          onClick={() => { void handleDeleteRecording(item.id) }}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                    {transcript ? (
                      <div className="hbs-voice-recording-text">
                        {temporary && <button type="button" className="hbs-voice-mini-btn" onClick={() => setTemporaryText(null)}>
                          {uiText('关闭临时结果')} <X size={11} /></button>}
                        {transcript}
                      </div>
                    ) : item.error ? (
                      <div className="hbs-voice-recording-error">{item.error}</div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* 语音词典卡片 */}
        <div className="hbs-voice-card">
          <div className="hbs-voice-row" data-setting-key="voice.vocabulary" tabIndex={-1}>
            <div className="hbs-voice-row-main">
              <span className="hbs-voice-row-label">{uiText('语音词典')}</span>
              <span className="hbs-voice-row-desc">
                {vocabulary.length > 0
                  ? uiText('听写应能识别的词语或短语 · 已配置 {{count}} 个词条', {
                      count: String(vocabulary.length),
                    })
                  : uiText('听写应能识别的专有名词、人名、项目术语或短语')}
              </span>
            </div>
            <div className="hbs-voice-row-right">
              <button
                type="button"
                className="hbs-voice-btn"
                onClick={openDictionaryModal}
              >
                {uiText('管理')}
              </button>
            </div>
          </div>

          {vocabulary.length > 0 && (
            <div className="hbs-voice-vocab-preview">
              {vocabulary.slice(0, 16).map((term) => (
                <span key={term} className="hbs-voice-vocab-chip">
                  <span>{term}</span>
                  <button
                    type="button"
                    className="hbs-voice-vocab-chip-remove"
                    aria-label={uiText('移除词条 {{term}}', { term })}
                    onClick={() => handleRemoveTerm(term)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))}
              {vocabulary.length > 16 && (
                <button
                  type="button"
                  className="hbs-voice-link-btn"
                  onClick={openDictionaryModal}
                >
                  {uiText('查看全部 {{count}} 项 ›', { count: String(vocabulary.length) })}
                </button>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 4. 与智能体能力路由互跳 */}
      <div className="hbs-voice-footer-note">
        <span>
          {uiText('语音识别（STT）、语音朗读（TTS）与实时通话（Live）的模型、渠道和缓存策略位于智能体能力路由。')}
        </span>
        <button
          type="button"
          className="hbs-voice-link-btn"
          onClick={() => navigate('/agent?section=route&tab=voice')}
        >
          {uiText('前往语音能力路由 ›')}
        </button>
      </div>

      {/* 语音词典管理原生 <dialog> */}
      <dialog
        ref={dialogRef}
        aria-labelledby={dictTitleId}
        {...({ closedby: 'any' } as Record<string, string>)}
        className="hbs-voice-dict-dialog"
      >
        <div className="hbs-voice-dict-head">
          <h2 id={dictTitleId} className="hbs-voice-dict-title">
            {uiText('管理语音词典')}
          </h2>
          <button
            type="button"
            className="hbs-voice-dict-close"
            aria-label={uiText('关闭')}
            onClick={closeDictionaryModal}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="hbs-voice-dict-body">
          <p className="hbs-voice-dict-hint">
            {uiText('添加容易被误识别的项目代号、技术术语、中英混排词或人名（支持用逗号或顿号一次添加多个），听写时会自动作为上下文热词提示传给识别模型。')}
          </p>

          {dictError && (
            <div
              role="alert"
              style={{
                padding: '6px 10px',
                marginBottom: 8,
                borderRadius: 6,
                background: 'color-mix(in srgb, var(--danger, #dc2626) 10%, transparent)',
                color: 'var(--danger, #dc2626)',
                fontSize: 12.5,
                wordBreak: 'break-word',
              }}
            >
              {dictError}
            </div>
          )}

          <form className="hbs-voice-dict-form" onSubmit={handleDictFormSubmit}>
            <label htmlFor={dictInputId} className="hbs-voice-sr-only">
              {uiText('新增语音词条')}
            </label>
            <input
              id={dictInputId}
              type="text"
              autoFocus
              className="hbs-voice-dict-input"
              placeholder={uiText('输入词语或短语，例如：鸿宝书、PromptEnvelope、Worktree')}
              value={dictInput}
              onChange={(event) => setDictInput(event.currentTarget.value)}
              onCompositionEnd={(event) => {
                lastCompositionEndRef.current = event.timeStamp
              }}
              onKeyDown={handleDictInputKeyDown}
            />
            <button
              type="submit"
              className="hbs-voice-btn"
              data-variant="primary"
              disabled={!dictInput.trim() || busy}
            >
              {uiText('添加')}
            </button>
          </form>

          <div className="hbs-voice-dict-list">
            {vocabulary.length === 0 ? (
              <div className="hbs-voice-dict-empty">
                {uiText('词典为空，添加后立即对后续听写生效')}
              </div>
            ) : (
              vocabulary.map((term) => (
                <span key={term} className="hbs-voice-vocab-chip">
                  <span>{term}</span>
                  <button
                    type="button"
                    className="hbs-voice-vocab-chip-remove"
                    aria-label={uiText('移除词条 {{term}}', { term })}
                    onClick={() => handleRemoveTerm(term)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              ))
            )}
          </div>
        </div>

        <div className="hbs-voice-dict-foot">
          <button
            type="button"
            className="hbs-voice-btn"
            data-variant="danger"
            disabled={vocabulary.length === 0 || busy}
            onClick={() => { void handleClearDictionary() }}
          >
            {uiText('清空词典')}
          </button>
          <button
            type="button"
            className="hbs-voice-btn"
            data-variant="primary"
            onClick={closeDictionaryModal}
          >
            {uiText('完成')}
          </button>
        </div>
      </dialog>
    </div>
  )
}
