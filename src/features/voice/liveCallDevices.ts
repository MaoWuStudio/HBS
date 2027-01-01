// SPDX-License-Identifier: MPL-2.0
import type { LIVE_AUDIO_DEVICE_EVENTS } from '@shared/contracts/voiceRouting'
import { resolveLiveTransportCapabilities } from '@shared/contracts/modalityRouting'
import { classifyMicrophoneDeviceKind, isPersonalAudioEndpointLabel } from './audioDeviceProfile'
import { captureStats } from './liveAudioUplink'
import { listAudioMediaDevices, startLivePcmMicStream, type LivePcmMicController, type GaplessPcmPlayer, type AudioDeviceOption } from './liveAudioBridge'
import { LIVE_METER_DEADBAND, LIVE_SPEECH_ONSET_RMS } from './liveCallRecordingTracker'
import type { LiveCallRecording } from './liveCallPersistence'
import type { LiveVideoSession } from './liveVideoSession'
import type { LiveVoiceRuntimeSnapshot } from './liveVoiceController'
import { publishVoicePersonalPreferences } from './voicePersonalPreferences'

export const DEFAULT_INPUT_DEVICES: readonly AudioDeviceOption[] = [{ deviceId: 'default', label: '默认麦克风' }]
export const DEFAULT_OUTPUT_DEVICES: readonly AudioDeviceOption[] = [{ deviceId: 'default', label: '默认扬声器' }]

interface DeviceOwner {
  readonly callId: string | null
  readonly player: GaplessPcmPlayer | null
  readonly video: LiveVideoSession | undefined
  readonly snapshot: LiveVoiceRuntimeSnapshot
  readonly recording: LiveCallRecording
  readonly inputSampleRate: number
  uiText(key: string): string
  isCurrent(): boolean
  update(patch: Partial<LiveVoiceRuntimeSnapshot>): void
}

/** Each call owns its input tracks, candidate microphone and device-change subscriptions. */
export function createLiveCallDevices(call: DeviceOwner) {
  let activeMic: LivePcmMicController | null = null
  let bindingMic: LivePcmMicController | undefined

  let deviceChangeCleanup: (() => void) | null = null
  let removeMicListeners: (() => void) | undefined
  let checkMicState: (() => void) | undefined
  let micRevision = 0
  let sinkRevision = 0
  let deviceScan = 0
  let inputMissing = false
  let outputMissing = false
  let pendingRecovery: Promise<void> | undefined
  let retryRecovery = false
  let outputBinding: Promise<void> | undefined

  async function stopActiveMicOnly(): Promise<void> {
    micRevision++
    const binding = bindingMic
    bindingMic = undefined
    void binding?.stop().catch(() => {})
    removeMicListeners?.()
    removeMicListeners = undefined
    call.recording.tracker.sealOpenUserSpeechSpan()
    call.player?.attachRecordingMicStream(null)
    const mic = activeMic
    activeMic = null
    if (mic) {
      await mic.stop().catch(() => {})
    }
  }

  function reportAudioDevice(event: typeof LIVE_AUDIO_DEVICE_EVENTS[number]) {
    if (!call.callId) return
    void window.workbench?.liveVoiceMedia?.({ type: 'audio-device', callId: call.callId, event })
      ?.catch(() => { /* A diagnostic cannot interrupt capture or playback. */ })
  }

  function reportCaptureSettings() {
    const track = activeMic?.getStream?.()?.getAudioTracks?.()[0]
    if (!call.callId || !activeMic || !track) return
    const capture = captureStats(track, activeMic.contextSampleRate)
    if (Object.keys(capture).length) {
      void window.workbench?.liveVoiceMedia?.({ type: 'audio-capture', callId: call.callId, capture })
        ?.catch(() => { /* Diagnostics must never interrupt device changes. */ })
    }
  }

  function bindOutputDevice(id: string) {
    const player = call.player
    if (!player) return
    const revision = ++sinkRevision
    // Serialize sink changes. A slow reconnect must never override a newer selection.
    const previous = outputBinding
    const next = outputBinding = (async () => {
      await previous
      if (!call.isCurrent() || player !== call.player || revision !== sinkRevision) return
      const applied = await player.setSinkId(id).catch(() => false)
      if (!call.isCurrent() || player !== call.player || revision !== sinkRevision) return
      if (applied) {
        outputMissing = false
        player.setMuted(call.snapshot.speakerMuted)
      }
      reportAudioDevice(applied ? 'output_rebound' : 'output_failed')
    })()
    return next
  }

  function recoverMicrophone() {
    if (pendingRecovery) {
      retryRecovery = true
      return pendingRecovery
    }
    const opening = openMicForActiveCall(call.snapshot.selectedInputDeviceId, call.snapshot.muted, true)
    const revision = micRevision
    const recovery = opening
      .catch(() => {
        if (!call.isCurrent() || revision !== micRevision || call.snapshot.closingByAssistant) return
        reportAudioDevice('input_failed')
        call.update({ micIssue: 'failed' })
      }).finally(() => {
        if (pendingRecovery !== recovery) return
        pendingRecovery = undefined
        // An arrival can race a failed open from the preceding removal event.
        if (retryRecovery) {
          retryRecovery = false
          void refreshLiveVoiceAudioDevices()
        }
      })
    pendingRecovery = recovery
    return recovery
  }

  async function retryLiveVoiceMicrophone(): Promise<void> {
    if (!call.callId || !activeMic || !call.snapshot.active || call.snapshot.closingByAssistant) return
    await (pendingRecovery ?? recoverMicrophone())
  }

  function retainDisconnectedHeadset(selected: string, previous: readonly AudioDeviceOption[], available: readonly AudioDeviceOption[]) {
    if (selected !== 'default') return selected
    const endpoint = previous.find(device => device.deviceId === 'default')?.endpointId
    if (!endpoint || available.some(device => device.deviceId === endpoint)) return selected
    // Only pin a known, removed headset for this call. A deliberate OS default
    // change while the headset is present continues to follow the system.
    const removed = previous.find(device => device.deviceId === endpoint)
    return isPersonalAudioEndpointLabel(removed?.label) ? endpoint : selected
  }

  async function refreshLiveVoiceAudioDevices(): Promise<void> {
    if (!call.isCurrent() || !call.snapshot.active || call.snapshot.closingByAssistant) return
    const scan = ++deviceScan
    const { inputs, outputs, unavailable } = await listAudioMediaDevices(call.uiText)
    if (scan !== deviceScan || !call.isCurrent() || !call.snapshot.active || call.snapshot.closingByAssistant) return
    if (unavailable) return
    const { inputDevices, outputDevices } = call.snapshot
    const input = retainDisconnectedHeadset(call.snapshot.selectedInputDeviceId, inputDevices, inputs)
    const output = retainDisconnectedHeadset(call.snapshot.selectedOutputDeviceId, outputDevices, outputs)
    const before = inputDevices.find(d => d.deviceId === 'default')?.endpointId
    const after = inputs.find(d => d.deviceId === 'default')?.endpointId
    const inputChanged = inputDevices !== DEFAULT_INPUT_DEVICES && input === 'default'
      && ((before && after && before !== after) || resolveKnownDeviceLabel(inputDevices, input) !== resolveKnownDeviceLabel(inputs, input))
    const outputChanged = outputDevices !== DEFAULT_OUTPUT_DEVICES && output === 'default'
      && resolveKnownDeviceLabel(outputDevices, output) !== resolveKnownDeviceLabel(outputs, output)
    // Keep explicit selections while they are absent. Do not capture from a
    // different microphone or play a private conversation through a fallback sink.
    call.update({ inputDevices: inputs, outputDevices: outputs, selectedInputDeviceId: input, selectedOutputDeviceId: output })
    if (!call.callId || !activeMic) return
    if (output !== 'default' && !outputs.some(d => d.deviceId === output)) {
      sinkRevision++
      if (!outputMissing) reportAudioDevice('output_lost')
      outputMissing = true
      call.player?.setMuted(true)
    } else if (outputChanged || outputMissing) {
      if (outputChanged) reportAudioDevice('output_changed')
      void bindOutputDevice(output)
    }
    const track = activeMic.getStream?.()?.getAudioTracks?.()[0]
    if (input !== 'default' && !inputs.some(d => d.deviceId === input)) {
      if (!inputMissing) reportAudioDevice('input_lost')
      inputMissing = true
      activeMic.setMuted(true)
      micRevision++
      call.update({ micLevel: 0, micIssue: 'missing' })
    } else if (inputChanged || inputMissing || track?.readyState === 'ended') {
      if (inputChanged) {
        const revision = ++micRevision
        reportAudioDevice('input_changed')
        // The new default is already in the snapshot. Another scan after an
        // obsolete open settles would see no change and miss this switch.
        if (pendingRecovery) {
          await pendingRecovery
          if (!call.isCurrent() || revision !== micRevision || call.snapshot.closingByAssistant) return
        }
      }
      if (track?.readyState === 'ended') inputMissing = true
      await recoverMicrophone()
    }
  }

  function resolveKnownDeviceLabel(
    devices: readonly AudioDeviceOption[],
    selectedId: string,
    placeholderPrefix?: string,
  ): string | undefined {
    const match = (selectedId && selectedId !== 'default'
      ? devices.find((d) => d.deviceId === selectedId)
      : (devices.find((d) => d.deviceId === 'default') ?? devices[0]))
    const label = match?.label?.trim() ?? ''
    if (!label || label === placeholderPrefix) return undefined
    return label
  }

  async function openMicForActiveCall(deviceId: string, muted: boolean, recovery = false,
    initialDevices?: Awaited<ReturnType<typeof listAudioMediaDevices>>): Promise<void> {
    if (!call.isCurrent() || !call.snapshot.active) return
    const revision = ++micRevision
    let verifySignal = recovery
    const inputDeviceLabel = resolveKnownDeviceLabel(initialDevices?.inputs ?? call.snapshot.inputDevices, deviceId, call.uiText('默认麦克风'))
    const outputDeviceLabel = resolveKnownDeviceLabel(
      initialDevices?.outputs ?? call.snapshot.outputDevices,
      call.snapshot.selectedOutputDeviceId,
      call.uiText('默认扬声器'),
    )
    let installed: LivePcmMicController | undefined
    const mic = await startLivePcmMicStream({
      targetSampleRate: call.inputSampleRate,
      requireSelectedDevice: true,
      needsPcm: () => call.isCurrent() && !call.video?.sendsAudioViaRtc && !call.snapshot.closingByAssistant,
      silenceWhileMuted: resolveLiveTransportCapabilities({ provider: call.snapshot.provider }).continuousPcmWhileMuted,
      deviceId,
      inputDeviceLabel,
      outputDeviceLabel,
      initialMuted: muted,
      onChunk: (pcmBase64, rate) => {
        if (!call.isCurrent() || activeMic !== installed || !call.callId || call.snapshot.closingByAssistant) return
        if (call.video?.sendsAudioViaRtc) return
        window.workbench?.sendLiveVoiceAudio?.({
          callId: call.callId,
          pcmBase64,
          sampleRate: rate,
          ...(call.player?.isRecording() && call.recording.scope === 'both'
            ? { recordingEndMs: call.player.getRecordingElapsedMs() } : {}),
        })
      },
      onLevel: (rms) => {
        if (!call.isCurrent() || activeMic !== installed || !call.snapshot.active) return
        if (verifySignal && !call.snapshot.muted && rms > 0) {
          verifySignal = false
          reportAudioDevice('input_signal')
        }
        if (call.snapshot.micIssue === 'weak' && rms >= LIVE_SPEECH_ONSET_RMS) call.update({ micIssue: null })
        call.video?.noteMicLevel(rms)
        if (call.player?.isRecording()) {
          const useLocalSpans = resolveLiveTransportCapabilities({
            provider: call.snapshot.provider,
            usesRtc: call.video?.usesRtc,
          }).usesLocalRecordingSpans
          call.recording.tracker.recordMicLevel(
            rms,
            call.player.getRecordingElapsedMs(),
            useLocalSpans,
            call.recording.scope,
          )
        }
        const rounded = Number(rms.toFixed(3))
        if (Math.abs(rounded - call.snapshot.micLevel) >= LIVE_METER_DEADBAND || (rounded === 0 && call.snapshot.micLevel !== 0)) {
          call.update({ micLevel: rounded })
        }
      },
    })
    const stale = () => !call.isCurrent() || revision !== micRevision || !call.snapshot.active || call.snapshot.closingByAssistant
    if (stale()) {
      await mic.stop().catch(() => {})
      return
    }
    const track = mic.getStream?.()?.getAudioTracks?.()[0]
    const ended = () => track?.readyState === 'ended'
    if (ended()) {
      await mic.stop().catch(() => {})
      throw new Error('live_microphone_ended')
    }
    const previousMic = activeMic
    const video = call.video
    const replacingRtc = previousMic && video?.sendsAudioViaRtc
    if (replacingRtc) {
      // Until replaceTrack succeeds, mute controls, recording and listeners still
      // belong to the old mic. The candidate must never transmit before commit.
      mic.setMuted(true)
      void bindingMic?.stop().catch(() => {})
      bindingMic = mic
      let bound = false
      try {
        await video.microphone(mic.getStream?.(), outputDeviceLabel)
        if (stale()) return
        if (ended()) throw new Error('live_microphone_ended')
        bound = true
      } finally {
        if (bindingMic === mic) {
          bindingMic = undefined
          if (!bound) {
            void mic.stop().catch(() => {})
            // The sender may have rejected the track while the local RTC mixer
            // already points at it. Restore both without opening another device.
            if (call.isCurrent() && call.video === video && activeMic === previousMic && !call.snapshot.closingByAssistant) {
              await video.microphone(previousMic.getStream?.(), outputDeviceLabel).catch(() => {
                // Preserve the original switch failure and keep the local track available for retry.
                if (call.isCurrent() && call.video === video && activeMic === previousMic) {
                  call.update({ micIssue: 'failed' })
                }
              })
            }
          }
        }
      }
    }
    if (replacingRtc || muted !== call.snapshot.muted) mic.setMuted(call.snapshot.muted)
    removeMicListeners?.()
    call.recording.tracker.sealOpenUserSpeechSpan()
    installed = activeMic = mic
    inputMissing = false
    call.update({ micIssue: null, micLevel: 0 })
    const onEnded = () => {
      if (!call.isCurrent() || mic !== activeMic || call.snapshot.closingByAssistant) return
      if (!inputMissing) reportAudioDevice('input_lost')
      inputMissing = true
      call.update({ micLevel: 0, micIssue: 'missing' })
      void refreshLiveVoiceAudioDevices()
    }
    const checkTrack = () => {
      if (!track || !call.isCurrent() || mic !== activeMic || call.snapshot.closingByAssistant || inputMissing) return
      if (track.readyState === 'ended') return onEnded()
      if (call.snapshot.muted) return
      const interrupted = track.muted || track.enabled === false
      if (interrupted && call.snapshot.micIssue !== 'interrupted') {
        reportAudioDevice('input_interrupted')
        call.update({ micLevel: 0, micIssue: 'interrupted' })
      } else if (!interrupted && call.snapshot.micIssue === 'interrupted') {
        reportAudioDevice('input_resumed')
        call.update({ micIssue: null })
      }
    }
    checkMicState = checkTrack
    track?.addEventListener?.('ended', onEnded)
    track?.addEventListener?.('mute', checkTrack)
    track?.addEventListener?.('unmute', checkTrack)
    removeMicListeners = () => {
      checkMicState = undefined
      track?.removeEventListener?.('ended', onEnded)
      track?.removeEventListener?.('mute', checkTrack)
      track?.removeEventListener?.('unmute', checkTrack)
    }
    checkTrack()
    try {
      call.player?.attachRecordingMicStream(mic.getStream?.() ?? null)
      if (!replacingRtc) await call.video?.microphone(mic.getStream?.(), outputDeviceLabel)
      if (call.isCurrent() && activeMic === mic) reportCaptureSettings()
      if (recovery && call.isCurrent() && activeMic === mic) reportAudioDevice('input_reopened')
    } catch (error) {
      if (activeMic === mic) inputMissing = true
      throw error
    } finally {
      await previousMic?.stop().catch(() => {})
    }
  }

  async function selectLiveVoiceInputDevice(deviceId: string): Promise<void> {
    const normalized = deviceId || 'default'
    const previousDeviceId = call.snapshot.selectedInputDeviceId
    if (!call.snapshot.active || !call.callId || call.snapshot.closingByAssistant) {
      call.update({ selectedInputDeviceId: normalized, errorMessage: null })
      publishVoicePersonalPreferences({ microphoneDeviceId: normalized })
      if (typeof window !== 'undefined' && typeof window.workbench?.setModalitySettings === 'function') {
        void window.workbench.setModalitySettings({
          voice: { microphoneDeviceId: normalized === 'default' ? null : normalized },
        }).catch(() => {})
      }
      return
    }
    deviceScan++
    call.update({ selectedInputDeviceId: normalized, errorMessage: null })
    try {
      await openMicForActiveCall(normalized, call.snapshot.muted)
      if (call.isCurrent() && call.snapshot.selectedInputDeviceId === normalized) {
        if (previousDeviceId !== normalized) reportAudioDevice('input_changed')
        publishVoicePersonalPreferences({ microphoneDeviceId: normalized })
        if (typeof window !== 'undefined' && typeof window.workbench?.setModalitySettings === 'function') {
          void window.workbench.setModalitySettings({
            voice: { microphoneDeviceId: normalized === 'default' ? null : normalized },
          }).catch(() => {})
        }
      }
    } catch (err) {
      if (call.isCurrent() && call.snapshot.selectedInputDeviceId === normalized) {
        reportAudioDevice('input_failed')
        call.update({
          selectedInputDeviceId: previousDeviceId,
          errorMessage: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  async function selectLiveVoiceOutputDevice(deviceId: string): Promise<void> {
    const normalized = deviceId || 'default'
    const prevOutputLabel = resolveKnownDeviceLabel(
      call.snapshot.outputDevices,
      call.snapshot.selectedOutputDeviceId,
      call.uiText('默认扬声器'),
    )
    const nextOutputLabel = resolveKnownDeviceLabel(
      call.snapshot.outputDevices,
      normalized,
      call.uiText('默认扬声器'),
    )
    call.update({ selectedOutputDeviceId: normalized })
    await bindOutputDevice(normalized)
    if (!call.isCurrent() || call.snapshot.selectedOutputDeviceId !== normalized) return
    if (
      call.snapshot.active
      && call.callId
      && !call.snapshot.closingByAssistant
      && !inputMissing
      && isPersonalAudioEndpointLabel(prevOutputLabel) !== isPersonalAudioEndpointLabel(nextOutputLabel)
    ) {
      const activeTrackLabel = activeMic?.getStream?.()?.getAudioTracks?.()[0]?.label
      const micKind = classifyMicrophoneDeviceKind(activeTrackLabel)
      if (micKind !== 'headset' && micKind !== 'virtual') {
        await openMicForActiveCall(
          call.snapshot.selectedInputDeviceId,
          call.snapshot.muted,
        ).catch(() => {})
      }
    }
  }

  function detach() {
    deviceChangeCleanup?.()
    deviceChangeCleanup = null
    deviceScan++
    sinkRevision++
    retryRecovery = false
    pendingRecovery = outputBinding = undefined
  }

  // Enumerating labels may overlap the handshake. Capture waits for admission.
  function discover() {
    const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
    let changed = false
    const invalidate = () => { changed = true }
    devices?.addEventListener?.('devicechange', invalidate)
    deviceChangeCleanup = () => devices?.removeEventListener?.('devicechange', invalidate)
    const pending = listAudioMediaDevices(call.uiText)
    return async (input: string) => {
      const devices = await pending
      if (!call.isCurrent()) return
      deviceChangeCleanup?.()
      deviceChangeCleanup = null
      await openMicForActiveCall(input, false, false, changed || devices.unavailable ? undefined : devices)
    }
  }

  async function watch() {
    await refreshLiveVoiceAudioDevices()
    if (!call.isCurrent() || typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return
    const devices = navigator.mediaDevices
    const refresh = () => { void refreshLiveVoiceAudioDevices() }
    devices.addEventListener('devicechange', refresh)
    deviceChangeCleanup = () => devices.removeEventListener('devicechange', refresh)
  }

  return {
    get mic() { return activeMic },
    get inputMissing() { return inputMissing },
    get outputMissing() { return outputMissing },
    checkMic: () => checkMicState?.(),
    discover, watch, detach, stopMic: stopActiveMicOnly, reportAudioDevice, reportCaptureSettings,
    retry: retryLiveVoiceMicrophone, refresh: refreshLiveVoiceAudioDevices,
    selectInput: selectLiveVoiceInputDevice, selectOutput: selectLiveVoiceOutputDevice,
  }
}
