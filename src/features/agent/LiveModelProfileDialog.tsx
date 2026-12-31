// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState } from 'react'
import { customRealtimeUrl, localLiveProtocols, type LocalLiveCapabilities, type LocalLiveProtocol, type LocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { isLocalLiveChannelId, type LiveModelProfile, type VoiceSettingsSnapshotDto } from '@shared/contracts/voiceRouting'
import { liveVideoProfiles } from '@shared/providers/capabilities/liveVideo'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { useI18n } from '@/i18n/I18nProvider'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { Field, LocalDialog } from './LocalRuntimeDialogs'
import { LocalLiveCapabilityCheck } from './LocalLiveCapabilityCheck'
import { saveModalitySettings } from './modalitySettings'
import './LiveModelProfileDialog.css'
import './LocalRuntimePanel.css'

type Target = Pick<LiveModelProfile, 'channelId' | 'model' | 'providerId'>
type Props = Target & { localUrl?: string; remoteUrl?: string; close: () => void }

function profileDraft(data?: LiveModelProfile | LocalLiveRoute) {
  return {
    protocol: data?.protocol,
    tools: data?.toolMode ?? 'auto',
    video: data?.video === undefined ? 'auto' : data.video ? 'video' : 'audio',
    fps: data && 'maxVideoFps' in data ? String(data.maxVideoFps ?? '') : '',
    edge: data && 'maxVideoLongEdge' in data ? String(data.maxVideoLongEdge ?? '') : '',
  }
}

function readSettings(voice: VoiceSettingsSnapshotDto, { channelId, model }: Target) {
  const match = voice.liveCallModels?.find(item => item.channelId === channelId && item.model === model)
  const profile = voice.live?.modelProfiles?.find(item => item.channelId === channelId && item.model === model)
  const legacy = voice.live?.localRoutes?.[channelId]
  const channel = isLocalLiveChannelId(channelId) ? voice.channels[channelId] : undefined
  return {
    registered: !!profile,
    draft: profileDraft(profile ?? (legacy?.model === model ? legacy : undefined)),
    capabilities: match?.capabilities ?? (channel?.localLiveModel === model ? channel.localLiveCapabilities : undefined),
  }
}

export function LiveModelProfileDialog({ channelId, model, providerId, localUrl, remoteUrl, close }: Props) {
  const { locale } = useI18n()
  const t = (zh: string, en: string) => locale === 'en-US' ? en : zh
  const text = usePrototypeText()
  const [initial, setInitial] = useState<ReturnType<typeof readSettings>>()
  const [failed, setFailed] = useState(false)
  const [revision, refresh] = useState(0)
  const [draft, setDraft] = useState(profileDraft)
  const [observed, setObserved] = useState<LocalLiveCapabilities>()
  const [remove, setRemove] = useState(false)
  const custom = isLocalLiveChannelId(channelId)
  const remote = custom && !localUrl
  const endpoint = remote ? customRealtimeUrl(channelId, remoteUrl) : undefined
  const dirty = remove || !!initial && JSON.stringify(initial.draft) !== JSON.stringify(draft)
  const confirm = useScopedConfirmation(draft)
  useEffect(() => {
    let obsolete = false
    setFailed(false)
    void window.workbench.getModalitySettings().then(snapshot => {
      if (obsolete) return
      if (!snapshot.voice) { setFailed(true); return }
      const next = readSettings(snapshot.voice, { channelId, model })
      setInitial(next)
      setDraft(next.draft)
    }).catch(() => { if (!obsolete) setFailed(true) })
    return () => { obsolete = true }
  }, [channelId, model, revision])
  const caps = observed ?? initial?.capabilities
  const source = caps && { protocol: text('协议预设'), handshake: text('握手声明'), catalog: text('服务目录'), tool: text('已收到原生调用') }[caps.source]
  const state = (available?: boolean) => text(available === undefined ? '未知' : available ? '支持' : '不支持')
  const audioOnly = draft.protocol === 'moshi' || draft.protocol === 'personaplex' || !custom && caps?.video === false
  const map = draft.protocol === 'map.realtime'
  const video = !audioOnly && draft.video !== 'audio' && (!map || draft.video === 'video')
  const submit = async () => {
    const target = { channelId, model, ...(providerId && { providerId }) }
    if (remove && !await confirm('remove', {
      title: t('移除地爬接入', 'Remove Groundcrawl setup'),
      body: t('此模型将退出实时通话列表，保留原有渠道及其他模型。', 'Remove this model from live calls and keep the channel and other models.'),
      label: text('移除'), tone: 'danger',
    }, current => current === draft)) return
    const maxVideoFps = video && draft.fps ? Number(draft.fps) : undefined
    const maxVideoLongEdge = video && draft.edge ? Number(draft.edge) : undefined
    if (!remove && maxVideoFps !== undefined && (!Number.isFinite(maxVideoFps) || maxVideoFps <= 0
      || caps?.maxVideoFps !== undefined && maxVideoFps > caps.maxVideoFps)) throw new Error(t('请填写有效的帧率上限。', 'Enter a valid frame rate limit.'))
    if (!remove && maxVideoLongEdge !== undefined && (!Number.isSafeInteger(maxVideoLongEdge) || maxVideoLongEdge <= 0
      || caps?.maxVideoLongEdge !== undefined && maxVideoLongEdge > caps.maxVideoLongEdge)) throw new Error(t('请填写有效的画面长边像素数。', 'Enter a valid long edge in pixels.'))
    const modelProfile: LiveModelProfile & { remove?: boolean } = remove ? { ...target, remove: true } : {
      ...target,
      ...(custom && draft.protocol && { protocol: draft.protocol }),
      ...(!audioOnly && draft.video !== 'auto' && { video: draft.video === 'video' }),
      ...(custom && !audioOnly && !map && draft.tools !== 'auto' && { toolMode: draft.tools }),
      ...(maxVideoFps && { maxVideoFps }), ...(maxVideoLongEdge && { maxVideoLongEdge }),
    }
    await saveModalitySettings({ voice: { live: { modelProfile } } })
    close()
  }
  const dismiss = async () => {
    if (!dirty || await confirm('dismiss', {
      title: text('未保存的修改'), body: t('放弃本次地爬接入设置？', 'Discard your changes to Groundcrawl?'),
      label: text('放弃修改'), tone: 'danger',
    }, current => current === draft)) close()
  }
  const protocolLabels: Record<LocalLiveProtocol, string> = {
    duplex: text('双工 16k'), realtime: 'Realtime 24k', server_vad: 'VAD 16k',
    'map.realtime': 'MAP · MiniCPM', moshi: 'Moshi', personaplex: 'PersonaPlex',
  }
  const auto = text('自动')
  const fpsLabel = t('视觉帧率上限（FPS）', 'Visual frame limit (FPS)')
  const fpsHint = t(
    `每秒最多发送多少张新画面。请按当前模型和服务实际支持的帧率填写，留空则自动匹配。例如，豆包 Seed Realtime 1.0 为 ${liveVideoProfiles.seedRealtime.maxFps} FPS，Gemini Live 为 ${liveVideoProfiles.gemini.maxFps} FPS。`,
    `Maximum new frames sent per second. Enter a rate supported by both your model and its service, or leave blank for automatic selection. For example, Doubao Seed Realtime 1.0 supports ${liveVideoProfiles.seedRealtime.maxFps} FPS and Gemini Live uses ${liveVideoProfiles.gemini.maxFps} FPS.`,
  )
  return <div className="hbs-live-profile">
    <LocalDialog title={t('地爬接入', 'Groundcrawl')} close={() => void dismiss()} locked={!initial || (remote && !endpoint && !remove)}
      confirm={remove ? text('移除') : text('保存')} submit={submit}
      before={remote && initial?.registered && <label className="hbs-local-check">
        <input type="checkbox" checked={remove} onChange={event => setRemove(event.target.checked)} />
        {t('移除地爬接入', 'Remove Groundcrawl setup')}
      </label>}>
      <div className="hbs-live-profile__name">
        <strong>{model}</strong>
        <span className="hbs-channel__caption">{providerId ?? channelId}</span>
      </div>
      {failed ? <div role="alert" className="hbs-local-error">{t('无法读取通话配置。', 'Cannot read call settings.')}
        <button type="button" className="hbs-channel__link" onClick={() => refresh(revision + 1)}>{text('重试')}</button>
      </div> : !initial ? <div role="status">{text('加载中…')}</div> : <>
        <div className="hbs-live-profile__summary">
          <div className="hbs-live-profile__head">
            <strong>{source ?? text('服务能力')}{caps?.protocol && ' · ' + protocolLabels[caps.protocol]}</strong>
            {localUrl && <LocalLiveCapabilityCheck provider={channelId} model={model} baseUrl={localUrl}
              known={undefined} onResult={setObserved} disabled={dirty || audioOnly} />}
          </div>
          <div className="hbs-live-profile__facts" role="status">
            <span>{text('画面输入')} <b>{state(caps?.video)}</b></span>
            <span>{text('原生工具')} <b>{state(caps?.tools)}</b></span>
            <span>{text('用户转写')} <b>{state(caps?.transcription)}</b></span>
          </div>
          {caps && <div className="hbs-channel__caption">
            {[caps.maxVideoFps && caps.maxVideoFps + ' FPS', caps.maxVideoLongEdge && caps.maxVideoLongEdge + ' px',
              caps.chunkPeriodMs && caps.chunkPeriodMs + ' ms', caps.videoFrameLayout].filter(Boolean).join(' · ')}
          </div>}
          {localUrl && <div className="hbs-channel__caption">{dirty
            ? t('保存后可检测新配置。', 'Save before checking the updated configuration.')
            : t('仅握手，不发送录音或画面，可能加载模型。', 'Checks the handshake without audio or images. May load the model.')}</div>}
          {remote && (endpoint ? <div className="hbs-channel__caption">{endpoint}<br />
            {t('保存后可在语音路由中选择此模型。连接时核实服务能力。', 'Choose this model in voice routing after saving. Capabilities are checked on connection.')}
          </div> : <div role="alert" className="hbs-local-error">{t('请先在渠道信息中填写有效的公网 HTTPS 服务地址。', 'First save a public HTTPS endpoint in channel settings.')}</div>)}
        </div>
        {!remove && <>
          {custom && <Field label={text('实时协议')}>
            <ThemedSelect aria-label={text('实时协议')} value={draft.protocol ?? ''} onChange={event =>
              setDraft({ ...draft, protocol: localLiveProtocols.find(p => p === event.target.value) })}>
              <option value="">{auto}</option>
              {localLiveProtocols.filter(p => !remote || p === 'realtime' || p === 'server_vad' || p === 'duplex')
                .map(p => <option key={p} value={p}>{protocolLabels[p]}</option>)}
            </ThemedSelect>
          </Field>}
          {custom && !audioOnly && <Field label={text('通话指令')}>
            {map ? <span>{text('原生工具')}</span> : <ThemedSelect aria-label={text('通话指令')} value={draft.tools}
              onChange={event => {
                const tools = event.target.value
                if (tools === 'auto' || tools === 'native' || tools === 'transcript') setDraft({ ...draft, tools })
              }}>
              <option value="auto">{auto}</option><option value="native">{text('原生工具')}</option>
              <option value="transcript">{text('用户转写')}</option>
            </ThemedSelect>}
          </Field>}
          <Field label={text('画面输入')}>
            {audioOnly ? <span>{text('仅音频')}</span> : <ThemedSelect aria-label={text('画面输入')}
              value={map && draft.video === 'auto' ? 'audio' : draft.video} onChange={event => setDraft({ ...draft, video: event.target.value })}>
              {!map && <option value="auto">{auto}</option>}
              <option value="audio">{text('仅音频')}</option>
              {custom && <option value="video">{text('支持共享画面')}</option>}
            </ThemedSelect>}
          </Field>
          {video && <>
            <Field label={fpsLabel} hint={fpsHint}>
              <input type="number" aria-label={fpsLabel} aria-description={fpsHint} placeholder={auto} step="any" min="0"
                max={caps?.maxVideoFps} value={draft.fps} onChange={event => setDraft({ ...draft, fps: event.target.value })} />
            </Field>
            <Field label={t('画面长边 (px)', 'Long edge (px)')}>
              <input type="number" aria-label={t('画面长边 (px)', 'Long edge (px)')} placeholder={auto} step="1" min="1"
                max={caps?.maxVideoLongEdge} value={draft.edge} onChange={event => setDraft({ ...draft, edge: event.target.value })} />
            </Field>
          </>}
        </>}
      </>}
    </LocalDialog>
  </div>
}
