// SPDX-License-Identifier: MPL-2.0
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle } from './runtime-voice-service'
import type { LiveToolDeclaration } from './live-voice-session-service'
import type { LiveVideoDiagnostics } from './live-video-diagnostics'
import { liveRecord } from './live-perception-coordinator'

interface MapProfile {
  readonly sampleRate: number
  readonly outputRate: number
  readonly unitSeconds: number
  mode(video: boolean): string
  init(instructions: string, tools: readonly LiveToolDeclaration[], wav?: string): object
}

function toPcm16(audio: string) {
  const raw = Buffer.from(audio, 'base64')
  if (!raw.length || raw.length % 4) throw new Error('invalid_map_audio')
  const pcm = Buffer.allocUnsafe(raw.length / 2)
  for (let i = 0; i < raw.length; i += 4) {
    const sample = raw.readFloatLE(i)
    if (!Number.isFinite(sample)) throw new Error('invalid_map_audio')
    pcm.writeInt16LE(Math.min(32767, Math.max(-32768, Math.round(sample * 32768))), i / 2)
  }
  return pcm.toString('base64')
}

/** The host owns media, permissions, tool execution and persistence. Each
 * connection owns its stream clock, partial calls and provider IDs. */
export function mapRealtime(profile: MapProfile, options: {
  videoDiagnostics?: LiveVideoDiagnostics | undefined
  model: string; video: boolean; reference?: string | undefined
  instructions: string; tools: readonly LiveToolDeclaration[]
  decode: (data: unknown) => string
}) {
  const mode = profile.mode(options.video)
  const setup = JSON.stringify({ type: 'session.init',
    payload: profile.init(options.instructions, options.tools, options.reference) })
  let frame: string | undefined
  let freshFrame = false
  let filled = 0
  const unit = Buffer.alloc(profile.sampleRate * profile.unitSeconds * 4)
  let sequence = 0
  const wrap = (connect: ConnectVoiceWebSocket): ConnectVoiceWebSocket => (url, headers, observer) => {
    let phase: 'queue' | 'init' | 'ready' | 'closed' = 'queue'
    let socket: VoiceWebSocketHandle
    let response = 0
    let speaking = false
    let text = ''
    let interrupted = false
    const pending = new Set<string>()
    const complete = new Set<string>()
    const revoked = new Set<string>()
    const send = (value: object) => socket.send(JSON.stringify(value))
    const emit = (type: string, fields?: object) => observer.message(JSON.stringify({ type, ...fields }))
    const fail = (message: string) => {
      if (phase === 'closed') return
      phase = 'closed'
      observer.error(new Error(message))
      socket.close(1000, 'map_protocol_error')
    }
    const output = () => ({ response_id: 'map-' + response, item_id: 'spoken-' + response })
    const finish = (full?: unknown) => {
      if (speaking) {
        if (!interrupted && (text || full)) emit('response.output_audio_transcript.done', {
          ...output(), transcript: typeof full === 'string' && full ? full : text,
        })
        emit('response.done', { response: { id: output().response_id, status: interrupted ? 'cancelled' : 'completed' } })
      }
      text = ''
      speaking = interrupted = false
    }
    const result = (id: string, content: string) => send({ type: 'input.tool_result', tool_call_id: id, content })
    function receive(event: unknown) {
      if (phase === 'closed' || !liveRecord(event)) return
      const type = event.type
      if (type === 'error') {
        const code = liveRecord(event.error) ? event.error.code : undefined
        return fail(code === 'worker_busy' ? '本地 MAP 服务正忙。' : 'MAP 服务拒绝了请求，请检查型号、输入模式和参考音频。')
      }
      if (type === 'session.closed') {
        phase = 'closed'
        socket.close(1000, 'session_closed')
        return
      }
      if (phase === 'queue' && type === 'session.queue_done') {
        phase = 'init'
        socket.send(setup)
        return
      }
      if (phase === 'init' && type === 'session.created') {
        const config = event.session_config
        if (!liveRecord(config) || config.fc_duplex !== true || (config.input_mode ?? event.mode) !== mode
          || event.model !== options.model || config.generate_audio !== !!options.reference
          || config.unit_sec != null && config.unit_sec !== profile.unitSeconds) {
          return fail('MAP 服务返回的型号、工具或媒体能力与所选配置不一致。请核对 /v1/info。')
        }
        phase = 'ready'
        emit('session.created', { session: { capabilities: { supports_tools: true, supports_video_input: options.video } } })
        return
      }
      if (phase !== 'ready') return fail('MAP 服务握手顺序不符，未开始发送语音。')
      if (type === 'response.spoken.delta') {
        if (interrupted) return
        const delta = Array.isArray(event.steps) ? event.steps.map(step =>
          liveRecord(step) && step.kind === 'text' && typeof step.text === 'string' ? step.text : '').join('') : ''
        if (!delta && !event.audio) return
        if (!speaking) {
          speaking = true
          response++
          emit('response.created', { response_id: output().response_id })
        }
        if (delta) {
          text += delta
          emit('response.output_audio_transcript.delta', { ...output(), delta })
        }
        if (options.reference && typeof event.audio === 'string' && event.audio) {
          emit('response.output_audio.delta', { ...output(), delta: toPcm16(event.audio),
            sample_rate: event.sample_rate ?? profile.outputRate })
        }
      } else if (type === 'response.spoken.end') {
        // Slot boundaries are not the end of a spoken turn.
        if (event.reason === 'listen' || event.reason === 'turn_eos') finish(event.full_text)
      } else if (type === 'response.tool_call.begin' || type === 'response.tool_call.done') {
        const id = event.tool_call_id
        if (typeof id !== 'string' || !id || complete.has(id)) return
        if (type === 'response.tool_call.begin') {
          pending.add(id)
          if (interrupted) revoked.add(id)
          return
        }
        pending.delete(id)
        complete.add(id)
        const call = event.call
        if (revoked.delete(id) || interrupted) return result(id, JSON.stringify({ ok: false, error: 'interrupted' }))
        if (!sequence || event.error || !liveRecord(call) || !liveRecord(call.arguments)
          || !options.tools.some(tool => tool.name === call.name)) {
          return result(id, JSON.stringify({ ok: false, error: 'invalid_tool_call' }))
        }
        emit('response.function_call_arguments.done', { call_id: id, name: call.name, arguments: JSON.stringify(call.arguments) })
      }
      // Private thinking, non-spoken spans and individual argument deltas
      // never become captions, tool requests or user transcripts.
    }
    socket = connect(url, headers, {
      ...observer,
      message(data) {
        try { receive(JSON.parse(options.decode(data))) }
        catch { fail('MAP 服务返回的实时数据格式无效。') }
      },
    }, 'map.realtime')
    return {
      send(data) {
        if (phase === 'closed' || data === setup) return // setup waits for session.queue_done
        const packet: unknown = JSON.parse(data)
        if (!liveRecord(packet) || phase !== 'ready') return
        if (packet.type === 'input.append') {
          socket.send(data)
          if (options.video) {
            options.videoDiagnostics?.written({ wire: 'map', maxFps: 1 / profile.unitSeconds, reused: !freshFrame })
            freshFrame = false
          }
        } else if (packet.type === 'response.cancel') {
          interrupted = speaking
          for (const id of pending) revoked.add(id)
        } else if (packet.type === 'conversation.item.create' && liveRecord(packet.item)
          && packet.item.type === 'function_call_output' && typeof packet.item.call_id === 'string'
          && typeof packet.item.output === 'string' && complete.has(packet.item.call_id)) {
          result(packet.item.call_id, packet.item.output)
        }
      },
      close(code, reason) {
        const ready = phase === 'ready'
        phase = 'closed'
        try { if (ready) send({ type: 'session.close' }) } finally { socket.close(code, reason) }
      },
    }
  }
  return {
    setup, wrap,
    url: (base: string) => base + '?model=' + encodeURIComponent(options.model) + '&mode=' + mode,
    frame(image: string | undefined) {
      frame = image
      freshFrame = !!image
      if (!image) filled = 0
    },
    append(pcm: Buffer) {
      const packets: string[] = []
      if (options.video && !frame) return packets
      for (let i = 0; i < pcm.length; i += 2) {
        unit.writeFloatLE(pcm.readInt16LE(i) / 32768, filled)
        filled += 4
        if (filled !== unit.length) continue
        filled = 0
        packets.push(JSON.stringify({ type: 'input.append', input: {
          input_id: 'u' + ++sequence, audio_base64: unit.toString('base64'),
          ...(options.video && { video_frames: [frame] }),
        } }))
      }
      return packets
    },
  }
}
