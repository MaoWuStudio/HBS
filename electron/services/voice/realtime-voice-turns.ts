// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceEventDto, LiveVoiceResponseUsageMetadata } from '@shared/contracts/voiceRouting'
import type { PersistLiveVoiceTurnFn } from './live-session-contracts'
import { providerDisplayLabel } from './live-session-utils'
import type { RealtimeVoiceUsage } from './realtime-voice-usage'

export interface RealtimeTurn {
  readonly turnIndex: number
  model?: string
  userText: string
  unverifiedInput?: boolean
  readonly assistantTexts: string[]
  readonly responseUsages: LiveVoiceResponseUsageMetadata[]
  awaitingUser: boolean
  awaitingAssistant: boolean
  delegated: boolean
  autonomous: boolean
  inputItemId?: string
  recordingStart?: number | undefined
  recordingEnd?: number | undefined
  playbackId?: number | undefined
  pendingText?: string
  sealedText?: { user: string; assistant: string }
}

interface TurnOptions {
  callId: string
  callStartedAt: number
  provider: string
  model: string
  voice: string
  sessionId?: string
  dictationOnly?: boolean
  external: boolean
  accounting: RealtimeVoiceUsage
  readonly assistantOnly: boolean
  readonly activeModel: string
  readonly rtc: boolean
  readonly speechItemId?: string
  readonly responseId?: string
  readCallHistory?: (callId: string) => { role: string; text: string }[]
  emitEvent: (event: LiveVoiceEventDto) => void
  persistTurn: PersistLiveVoiceTurnFn
  track: (task: Promise<void>) => Promise<void>
}

/** The same buffer receives speech, tool and usage events across RTC/WS handoffs.
 * Provider item IDs are scoped to a connection; saved turn indices span the call. */
export function createRealtimeTurns(input: TurnOptions) {
  const { callId, callStartedAt, provider, accounting } = input
  const channelBadge = [providerDisplayLabel(provider), input.model, input.voice]
    .filter(Boolean)
    .join(' · ')
  let nextTurnIndex = 0
  let callTurnsCommitted = false
  const buffer: RealtimeTurn[] = []
  const inputTurns = new Map<string, RealtimeTurn>()
  const outputTurns = new Map<string, { turn: RealtimeTurn; index: number }>()
  let lastRtcTurn: RealtimeTurn | undefined
  const responseTurnById = new Map<string, RealtimeTurn>()
  let currentResponseTurn: RealtimeTurn | null = null
  const pendingPersistPromises: Promise<void>[] = []
  const pendingUsages: LiveVoiceResponseUsageMetadata[] = []
  const attachPendingUsage = (turn: RealtimeTurn) => {
    if (pendingUsages.length > 0) {
      turn.responseUsages.push(...pendingUsages.splice(0))
    }
  }

  const beginConnection = () => {
    inputTurns.clear()
    outputTurns.clear()
    lastRtcTurn = undefined
    responseTurnById.clear()
    // Usage without a matching transcript stays on the retired connection.
    if (pendingUsages.length) {
      const last = buffer.at(-1)
      if (last) attachPendingUsage(last)
      else pendingUsages.length = 0
    }
  }

  // Reserve the turn at the speech boundary, not when asynchronous STT
  // happens to finish. Only unbound legacy half-turns may use FIFO pairing.
  const createTurn = (): RealtimeTurn => {
    const turn = { turnIndex: nextTurnIndex++, userText: '', assistantTexts: [], responseUsages: [],
      awaitingUser: true, awaitingAssistant: true, delegated: false, autonomous: false }
    buffer.push(turn)
    return turn
  }
  const reserveInput = (itemId: string, startsUtterance = false) => {
    const existing = inputTurns.get(itemId)
    if (existing) return existing
    const legacy = !startsUtterance && !input.speechItemId
      ? buffer.find(t => t.awaitingUser && !t.inputItemId) : undefined
    const turn = legacy ?? createTurn()
    turn.inputItemId = itemId
    inputTurns.set(itemId, turn)
    return turn
  }

  const finishPendingInputs = () => {
    for (const turn of inputTurns.values()) {
      if (turn.awaitingUser && turn.pendingText?.trim()) {
        turn.userText = turn.pendingText.trim()
        if (input.external) turn.unverifiedInput = true
        turn.awaitingUser = false
      }
    }
  }

  // MAP and Moshi only send assistant captions. An absent microphone transcript
  // on these wires is expected, not evidence of an ambient-noise response.
  const keepTranscript = (turn: RealtimeTurn, user: string, assistant: string) =>
    !!user || !!assistant && (turn.autonomous || input.assistantOnly)
  const sealIfReady = (turn: RealtimeTurn) => {
    if (input.dictationOnly || turn.awaitingUser || turn.awaitingAssistant) return
    const u = turn.userText.trim()
    const a = turn.assistantTexts.join('\n\n').trim()
    if (!keepTranscript(turn, u, a)) return
    if (turn.sealedText?.user === u && turn.sealedText.assistant === a) return
    turn.sealedText = { user: u, assistant: a }
    turn.model ??= input.activeModel
    const { recordingStart, recordingEnd, playbackId } = turn
    input.emitEvent({
      type: 'turn_sealed',
      callId,
      turnIndex: turn.turnIndex,
      ...(!input.rtc && { recording: {
        ...(recordingStart !== undefined && recordingEnd !== undefined && recordingEnd > recordingStart
          ? { user: { startMs: recordingStart, endMs: recordingEnd } } : {}),
        ...(playbackId !== undefined && { playbackId }),
      } }),
      userText: u,
      assistantText: a,
      ...(turn.delegated ? { delegated: true } : {}),
      ...(turn.unverifiedInput && { unverifiedInput: true }),
      ...(turn.autonomous ? { autonomous: true } : {}),
    })
  }

  const bindUsage = (responseId: string | undefined, snapshot: LiveVoiceResponseUsageMetadata, trailing: boolean) => {
    const boundTurn = (responseId ? responseTurnById.get(responseId) : undefined)
      ?? currentResponseTurn
      ?? (input.speechItemId ? inputTurns.get(input.speechItemId) : undefined)
      ?? buffer.find(t => t.awaitingAssistant || t.awaitingUser)
      ?? (trailing ? lastRtcTurn : undefined)
    if (boundTurn) {
      boundTurn.responseUsages.push(snapshot)
    } else {
      pendingUsages.push(snapshot)
    }
  }

  const bindAssistant = (turn: RealtimeTurn) => {
    currentResponseTurn = turn
    if (input.responseId) responseTurnById.set(input.responseId, turn)
    attachPendingUsage(turn)
  }

  const recordAssistant = (doneText: string, wasAutonomous: boolean, playbackId?: number) => {
    if (!doneText) return
    const currentInput = input.speechItemId ? inputTurns.get(input.speechItemId) : undefined
    const waiting = wasAutonomous ? undefined : currentResponseTurn
      ?? (currentInput?.awaitingAssistant ? currentInput : undefined)
      ?? buffer.find(t => t.awaitingAssistant && (!t.inputItemId || !t.awaitingUser))
    const turn = waiting ?? createTurn()
    turn.playbackId ??= playbackId
    turn.assistantTexts.push(doneText)
    turn.awaitingAssistant = false
    if (wasAutonomous) {
      turn.autonomous = true
      turn.awaitingUser = false
    }
    bindAssistant(turn)
    sealIfReady(turn)
  }

  const closePriorResponses = () => {
    for (const prevTurn of buffer) {
      if (prevTurn.awaitingAssistant && (prevTurn.inputItemId || (!prevTurn.awaitingUser && prevTurn.userText.trim()))) {
        prevTurn.awaitingAssistant = false
        sealIfReady(prevTurn)
      }
    }
  }

  const finishInput = (transcript: string, bound?: RealtimeTurn) => {
    const waiting = bound ?? buffer.find(t => t.awaitingUser && !t.inputItemId)
    if (transcript) {
      const turn = waiting ?? createTurn()
      turn.userText = transcript
      turn.awaitingUser = false
      if (!waiting) attachPendingUsage(turn)
      else sealIfReady(turn)
    } else {
      if (!waiting) return false
      waiting.awaitingUser = false
      // An empty ASR final can still be followed by audio or a correction.
      if (!waiting.inputItemId) waiting.awaitingAssistant = false
    }
    return true
  }

  const finishTrailingInput = (text: string) => {
    const waiting = buffer.find(t => t.awaitingUser && !t.inputItemId)
    const turn = waiting ?? createTurn()
    turn.userText = text
    if (input.external) turn.unverifiedInput = true
    turn.awaitingUser = false
    if (!waiting) turn.awaitingAssistant = false
  }

  const sealAll = () => {
    for (const turn of buffer) {
      turn.awaitingUser = false
      turn.awaitingAssistant = false
      sealIfReady(turn)
    }
  }

  const sealHandoff = (user: string, unverified: boolean, hasRtcTurn: boolean) => {
    let userTurn: RealtimeTurn | undefined
    if (user) {
      userTurn = buffer.find(t => t.awaitingUser && !t.inputItemId) ?? createTurn()
      userTurn.userText = user
      if (unverified) userTurn.unverifiedInput = true
      attachPendingUsage(userTurn)
    }
    sealAll()
    if (hasRtcTurn) lastRtcTurn = buffer.at(-1)
    return userTurn
  }

  const commit = () => {
    sealAll()
    if (callTurnsCommitted) return
    callTurnsCommitted = true
    if (!input.sessionId || input.dictationOnly) return
    const turnsToPersist = buffer
      .splice(0)
      .filter(t => keepTranscript(t, t.userText.trim(), t.assistantTexts.join('\n\n').trim()))
    if (turnsToPersist.length === 0) return
    if (pendingUsages.length > 0) {
      turnsToPersist.at(-1)!.responseUsages.push(...pendingUsages.splice(0))
    }
    const targetSessionId = input.sessionId
    const p = (async () => {
      for (const turn of turnsToPersist) {
        const u = turn.userText.trim()
        const a = turn.assistantTexts.join('\n\n').trim()
        const usage = accounting.summarize(turn.responseUsages)
        const saved = await input
          .persistTurn({
            sessionId: targetSessionId,
            userText: u,
            assistantText: a,
            modelId: turn.model ?? input.model,
            providerLabel: providerDisplayLabel(provider),
            liveVoiceCallTurn: {
              schemaVersion: 1,
              callId,
              turnIndex: turn.turnIndex,
              callStartedAt,
              channelBadge: turn.model && turn.model !== input.model ? [providerDisplayLabel(provider), turn.model, input.voice].join(' · ') : channelBadge,
              ...(turn.delegated ? { delegated: true } : {}),
              ...(turn.unverifiedInput && { unverifiedInput: true }),
              ...(!u ? { syntheticUserPlaceholder: true } : {}),
              ...(!a ? { syntheticAssistantPlaceholder: true } : {}),
              ...(usage ? { usage } : {}),
            },
          })
          .catch(() => false)
        if (saved) {
          input.emitEvent({
            type: 'turn_persisted',
            callId,
            sessionId: targetSessionId,
            turnIndex: turn.turnIndex,
            userText: u,
            assistantText: a,
          })
        }
      }
    })()
    pendingPersistPromises.push(input.track(p))
  }

  const history = () => buffer.flatMap(turn => turn.unverifiedInput ? [] : [
    { role: 'user', text: turn.userText }, { role: 'assistant', text: turn.assistantTexts.join(' ') },
  ]).filter(row => row.text)
  const continuationSummary = () => {
    // Merge the checkpoint with the latest local exchange, which may not be persisted yet.
    const excerpt = (row: { role: string; text: string }) => {
      const chars = Array.from(row.text.trim())
      const text = chars.length <= 400 ? chars.join('')
        : chars.slice(0, 199).join('') + '…' + chars.slice(-200).join('')
      return row.role + ': ' + text
    }
    const recent = buffer.slice(-4).flatMap(turn => [
      { role: 'user', text: turn.userText }, { role: 'assistant', text: turn.assistantTexts.join(' ') },
    ]).filter(row => row.text.trim())
    let checkpoint: typeof recent = []
    if (recent.length < 8) {
      try {
        checkpoint = (input.readCallHistory?.(callId) ?? []).slice(-8).filter(row =>
          (row.role === 'user' || row.role === 'assistant') && typeof row.text === 'string' && row.text.trim())
      } catch { /* Local turns remain available even if checkpoint storage is offline. */ }
    }
    // A checkpoint may contain only the beginning of a long local transcript.
    let overlap = Math.min(checkpoint.length, recent.length)
    while (overlap && !checkpoint.slice(-overlap).every((row, i) => {
      const current = recent[i]!
      const text = row.text.trim()
      return current.role === row.role && (current.text.trim() === text
        || Array.from(text).length === 400 && current.text.trim().startsWith(text))
    })) overlap--
    return [...checkpoint.slice(0, checkpoint.length - overlap), ...recent].slice(-8).map(excerpt).join('\n')
  }

  const acceptLateOutput = (event: Record<string, unknown>, itemId: string | undefined,
    rawDoneText: string, playbackId: () => number | undefined) => {
    const prior = itemId && outputTurns.get(itemId)
    if (prior) {
      // A correction can arrive while another response is speaking.
      // Leave that response's partial transcript and VAD state intact.
      const corrected = rawDoneText.trim()
      if (corrected && corrected !== prior.turn.assistantTexts[prior.index]) {
        prior.turn.assistantTexts[prior.index] = corrected
        input.emitEvent({ type: 'transcript', callId, role: 'assistant', final: true, text: corrected,
          ...(typeof event.item_id === 'string' && { itemId: event.item_id }) })
        sealIfReady(prior.turn)
      }
      return true
    }
    // A completed response can still deliver its first final transcript
    // while another response owns the playback and partial text.
    const origin = typeof event.response_id === 'string' ? responseTurnById.get(event.response_id) : undefined
    if (origin && origin !== currentResponseTurn) {
      const text = rawDoneText.trim()
      if (text) {
        origin.playbackId ??= playbackId()
        if (itemId) outputTurns.set(itemId, { turn: origin, index: origin.assistantTexts.length })
        origin.assistantTexts.push(text)
        origin.awaitingAssistant = false
        sealIfReady(origin)
      }
      return true
    }
    return false
  }

  const forTool = (responseId: unknown, autonomous: boolean, delegate: boolean) => {
    const responseTurn = typeof responseId === 'string' ? responseTurnById.get(responseId) : undefined
    let preToolTurn = responseTurn ?? currentResponseTurn
      ?? (input.speechItemId && !autonomous ? inputTurns.get(input.speechItemId) : undefined)
    if (!preToolTurn && delegate && !autonomous) {
      preToolTurn = buffer.find(t => !t.inputItemId && (t.awaitingAssistant || t.awaitingUser))
        ?? createTurn()
      bindAssistant(preToolTurn)
    }
    return preToolTurn
  }

  return {
    beginConnection, finishPendingInputs, reserveInput, finishInput, finishTrailingInput, closePriorResponses,
    sealHandoff, commit, bindUsage, recordAssistant, acceptLateOutput, forTool, history, continuationSummary,
    writes: pendingPersistPromises,
    get awaitingInput() { return buffer.some(turn => turn.awaitingUser) },
    get current() { return currentResponseTurn },
    inputFor: (id: string) => inputTurns.get(id),
    clearResponse() { currentResponseTurn = null },
    beginResponse(autonomous: boolean) {
      const source = input.speechItemId ? inputTurns.get(input.speechItemId) : undefined
      currentResponseTurn = !autonomous && source?.awaitingAssistant ? source : null
      if (input.responseId && currentResponseTurn) responseTurnById.set(input.responseId, currentResponseTurn)
    },
    indexOutput(itemId: string) {
      if (currentResponseTurn) outputTurns.set(itemId, { turn: currentResponseTurn, index: currentResponseTurn.assistantTexts.length - 1 })
    },
  }
}
