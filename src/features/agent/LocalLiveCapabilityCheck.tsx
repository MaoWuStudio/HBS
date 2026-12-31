// SPDX-License-Identifier: MPL-2.0
import { useState } from 'react'
import type { LocalLiveCapabilities } from '@shared/contracts/localLiveVoice'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { hydrateVoicePersonalPreferencesFromHost } from '@/features/voice/voicePersonalPreferences'

export function LocalLiveCapabilityCheck({ provider, baseUrl, model, known, disabled, onResult }: {
  provider: string; baseUrl: string; model: string; known: LocalLiveCapabilities | undefined; disabled: boolean
  onResult?: (capabilities: LocalLiveCapabilities) => void
}) {
  const text = usePrototypeText()
  const [probing, setProbing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [result, setResult] = useState<LocalLiveCapabilities>()
  const caps = result ?? known
  const state = (value: boolean | undefined) => text(value === true ? '支持' : value === false ? '不支持' : '未知')
  async function check() {
    setProbing(true)
    setFailed(false)
    try {
      const { liveCapabilities } = await window.workbench.localRuntime({ action: 'probeLive', provider, baseUrl, model })
      if (!liveCapabilities) throw new Error('local_live_unavailable')
      setResult(liveCapabilities)
      onResult?.(liveCapabilities)
      void hydrateVoicePersonalPreferencesFromHost(true)
    } catch { setFailed(true) } finally { setProbing(false) }
  }
  const source = caps?.source === 'tool' ? text('已收到原生调用') : caps?.source === 'handshake'
    ? text('握手声明') : caps?.source === 'catalog' ? text('服务目录') : text('协议预设')
  return <div style={{ textAlign: 'right', whiteSpace: 'normal' }}>
    {caps && !onResult && <div className="hbs-channel__caption" role="status">
      {source}{caps.protocol && ' · ' + caps.protocol}<br />
      {text('原生工具')} {state(caps.tools)} · {text('用户转写')} {state(caps.transcription)} · {text('画面输入')} {state(caps.video)}
    </div>}
    {failed && <div role="alert">{text('检测失败，请确认本机服务已启动且空闲。')}</div>}
    <button type="button" className="hbs-channel__link" disabled={disabled || probing} onClick={() => void check()}>
      {text(probing ? '检测中…' : '检测能力')}
    </button>
  </div>
}
