// SPDX-License-Identifier: MPL-2.0
import { openMoshiOpus } from './moshi-opus'
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle } from './runtime-voice-service'

// The Python servers exchange a continuous Opus stream. No WebSocket
// subprotocol, client setup message, tool call or microphone ASR is defined.
// https://github.com/kyutai-labs/moshi/blob/main/moshi/moshi/server.py
// https://github.com/NVIDIA/personaplex/blob/main/moshi/moshi/server.py
export function moshiRealtime(url: (base: string) => string) {
  const wrap = (connect: ConnectVoiceWebSocket): ConnectVoiceWebSocket => (address, headers, observer) => {
    let phase: 'handshake' | 'loading' | 'ready' | 'closed' = 'handshake'
    let codec: Awaited<ReturnType<typeof openMoshiOpus>> | undefined
    let socket: VoiceWebSocketHandle
    let sequence = 0
    let response: string | undefined
    let pending: Buffer[] = []
    const utf8 = new TextDecoder('utf-8', { fatal: true })
    const emit = (type: string, fields?: object) => observer.message(JSON.stringify({ type, ...fields }))
    const dispose = () => {
      phase = 'closed'
      pending = []
      codec?.close()
      codec = undefined
    }
    const fail = (message: string) => {
      if (phase === 'closed') return
      dispose()
      try { observer.error(new Error(message)) }
      finally { socket.close(1000, 'moshi_protocol_error') }
    }
    const begin = () => {
      if (!response) {
        response = 'moshi-' + ++sequence
        emit('response.created', { response_id: response })
      }
      return { response_id: response }
    }
    const receive = (data: Buffer) => {
      if (phase !== 'ready' || !codec) return
      if (data[0] === 1) {
        const pcm = codec.decode(data.subarray(1))
        if (pcm) emit('response.output_audio.delta', { ...begin(), delta: pcm.toString('base64'), sample_rate: 24000 })
      } else if (data[0] === 2) {
        const delta = utf8.decode(data.subarray(1))
        if (!delta) return
        emit('response.output_audio_transcript.delta', { ...begin(), delta })
        // Bound each displayed caption to natural punctuation. This is a
        // presentation boundary only, never a user turn or task completion.
        if (/[.!?。！？\n]\s*$/u.test(delta)) emit('response.output_audio_transcript.done', { response_id: response })
      }
    }
    const start = async () => {
      phase = 'loading'
      try { codec = await openMoshiOpus() }
      catch { fail('无法加载 Opus 编解码器，请检查应用安装。'); return }
      if (phase !== 'loading') { dispose(); return }
      phase = 'ready'
      emit('session.created', { session: { capabilities: { supports_tools: false, supports_video_input: false } } })
      try {
        for (const packet of pending) receive(packet)
        pending = []
      } catch { fail('本地双工服务返回的音频或文字格式无效。') }
    }

    socket = connect(address, headers, {
      ...observer,
      closed(code) {
        dispose()
        observer.closed(code, '')
      },
      message(raw) {
        if (phase === 'closed') return
        const data = raw instanceof ArrayBuffer ? Buffer.from(raw)
          : ArrayBuffer.isView(raw) ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : undefined
        if (!data?.length) return fail('本地双工服务需要二进制 WebSocket 消息。')
        if (data[0] === 5) return fail('本地双工服务拒绝了请求，请检查服务配置。')
        if (phase === 'handshake') {
          if (data[0] !== 0 || data.length !== 1) return fail('本地双工服务未返回就绪信号。')
          if (!socket.sendBinary) return fail('当前连接不支持二进制音频。')
          void start()
          return
        }
        if (data[0] === 0) return fail('本地双工服务重复发送了握手消息。')
        if (phase === 'loading') pending.push(data)
        else {
          try { receive(data) }
          catch { fail('本地双工服务返回的音频或文字格式无效。') }
        }
      },
    }, 'moshi')

    return {
      send(value) {
        if (phase !== 'ready' || !codec || !value) return
        if (value.startsWith('pcm:')) {
          try {
            const encoded = codec.encode(Buffer.from(value.slice(4), 'base64'))
            if (encoded) socket.sendBinary!(Buffer.concat([Buffer.from([1]), encoded]))
          } catch { fail('本地双工通话无法编码或发送麦克风音频。') }
          return
        }
        const control: unknown = JSON.parse(value)
        if (response && control && typeof control === 'object'
          && 'type' in control && control.type === 'response.cancel') {
          // Flush locally. The next output opens a new presentation segment
          // while the decoder keeps its predictor and Ogg page sequence.
          const id = response
          response = undefined
          emit('response.done', { response: { id, status: 'cancelled' } })
        }
      },
      close(code, reason) {
        if (phase === 'closed') return
        dispose()
        socket.close(code, reason)
      },
    }
  }
  return {
    setup: '', url, wrap,
    append: (pcm: Buffer) => 'pcm:' + pcm.toString('base64'),
    frame(image?: string) { if (image) throw new Error('live_video_model_unavailable') },
  }
}
