// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState } from 'react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import type { useInstructionPredictionState } from '@/features/chat/composer/useInstructionPredictionState'
import { resolveSelectedModelOption, useWorkbenchStore } from '@/store'
import { predictionPrompts } from '@shared/agents/predictionPrompts'
import { predictionChoices, predictionWorkspaceKey, predictionSettingsForScope, type PredictionPromptName, type PredictionPreview,
  type PredictionPolicy } from '@shared/agents/predictionPolicy'
import type { InstructionPredictionSettings } from '@shared/agents/instructionPrediction'
import { useSettingsDraft } from './settingsSectionDrafts'
import { usePredictionTargets } from './usePredictionTargets'
import { PredictionInputs } from './PredictionInputs'
import { ConversationModelSettings } from './ConversationModelSettings'
import './PredictionPolicyPanel.css'

type Model = ReturnType<typeof useInstructionPredictionState>
type Choice = Exclude<keyof typeof predictionChoices, 'contextMode' | 'resources' | 'reviewMode'>
const labels: Record<Choice, string[]> = {
  route: ['模型来源', '沿用已有选择', '跟随会话', '专用模型', '辅助路由'],
  reasoning: ['推理强度', '自动', '关闭', '低', '中', '高'],
  profileScope: ['生效画像', '全局', '工作区', '会话'],
  direction: ['候选方向', '自然预测', '辅助思考', '自定义'],
  expression: ['表达方式', '忠实原意', '整理意图', '优化表达'],
  environmentMode: ['环境感知', '关闭', '仅本机提醒', '相关事实用于预测'],
}
const names: Record<PredictionPromptName, string> = {
  next_turn: '下一步', completion: '续写', thinking: '辅助思考', multiple: '多候选', profile: '提炼画像',
}
const switches = { chatEnabled: '对话预测', pluginEnabled: '插件预测', profileEnabled: '使用画像', learningEnabled: '采集学习样本',
  historyEnabled: '保存预测历史', checkOmissions: '检查遗漏', includePersonalStyle: '叠加个人风格', localOnly: '仅本机模型' }
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

export function predictionPolicyPanel(prediction: Model) {
  return <PredictionPolicyPanel prediction={prediction} />
}

function PredictionPolicyPanel({ prediction }: { prediction: Model }) {
  const uiText = usePrototypeText()
  const { sessionId, workspacePath: path, names: targets } = usePredictionTargets()
  const { extensions } = useInstalledExtensions()
  const scopes = [{ key: '', name: uiText('全局') },
    ...(path ? [{ key: predictionWorkspaceKey(path), name: targets.workspace }] : []),
    ...(sessionId ? [{ key: 'session:' + sessionId, name: targets.session }] : []),
    ...extensions.filter(item => item.enabled).map(item => ({ key: 'plugin:' + item.id, name: uiText('插件 · {{name}}', { name: item.name }) })),
  ]
  const [selected, select] = useState('')
  const scope = scopes.find(item => item.key === selected)
  return <section className="hbs-pred-policy">
    <div className="hbs-pred-body">
      <label>{uiText('设置范围')}<ThemedSelect value={selected} data-hbs-tooltip={selected.startsWith('workspace:') ? path : scope?.name} onChange={event => select(event.currentTarget.value)}>
        {!scope && <option value={selected} disabled>{uiText('原对象已不可用')}</option>}
        {scopes.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}
      </ThemedSelect></label>
      {scope && <PolicyEditor key={JSON.stringify([scope.key, sessionId, path])} scope={scope.key} prediction={prediction} path={path} sessionId={sessionId} />}
    </div>
  </section>
}

function PolicyEditor({ prediction, scope, sessionId, path }: {
  prediction: Model; scope: string; sessionId?: string | null; path?: string | null
}) {
  const uiText = usePrototypeText()
  const { settings } = prediction.state
  const plugin = scope.startsWith('plugin:')
  const [draft, edit] = useSettingsDraft<{ policy: PredictionPolicy; base: InstructionPredictionSettings } | null>('policy:' + scope, null)
  const [undo, setUndo] = useState<{ before: PredictionPolicy; after: InstructionPredictionSettings }>()
  const [name, setName] = useState<PredictionPromptName>('next_turn')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<PredictionPreview>()
  const [testDraft, setTestDraft] = useState('')
  const [result, setResult] = useState<readonly string[]>()
  const operation = useRef<string | null>(null)
  const saved = (scope ? settings.overrides?.[scope] : settings.policy) ?? {}
  const policy = draft?.policy ?? saved
  const scoped = (p: PredictionPolicy) => {
    if (!scope) return { policy: p }
    const overrides = { ...settings.overrides }
    if (Object.keys(p).length) overrides[scope] = p
    else delete overrides[scope]
    return { overrides }
  }
  const effective = predictionSettingsForScope({ ...settings, ...scoped(policy) }, scope ? path : null,
    scope.startsWith('session:') ? sessionId : null, plugin ? scope.slice(7) : undefined)
  const invalidate = () => { setStatus(''); setPreview(undefined); setResult(undefined); setError('') }
  useEffect(() => () => {
    const id = operation.current
    operation.current = null
    if (id) void window.workbench.cancelInstructionPrediction?.(id)
  }, [])
  const revision = JSON.stringify(settings)
  useEffect(() => { setPreview(undefined); setResult(undefined) }, [revision])
  const change = (patch: PredictionPolicy) => {
    invalidate()
    const next = { ...policy, ...patch }
    for (const key of Object.keys(next) as (keyof PredictionPolicy)[]) if (next[key] === undefined) delete next[key]
    edit({ policy: next, base: draft?.base ?? settings })
  }
  const save = async (value: PredictionPolicy, expected: InstructionPredictionSettings, reverting = false) => {
    setBusy(true)
    invalidate()
    try {
      const next = await prediction.updateSettings({ ...scoped(value), expectedSettings: expected })
      edit(null)
      setUndo(reverting ? undefined : { before: saved, after: next.settings })
      setStatus(reverting ? uiText('已撤销') : uiText('已保存'))
    } catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }
  const inspect = async (send: boolean) => {
    const api = window.workbench
    const state = useWorkbenchStore.getState()
    const model = resolveSelectedModelOption(state.availableModels, state.selectedModel, state.selectedBackendType)
    const request = { requestId: 'test-' + crypto.randomUUID(), sessionId: sessionId ?? null, workspacePath: path, draftText: testDraft,
      trigger: 'manual' as const, fallbackModel: model && { provider: model.providerId, model: model.modelId, backendType: model.backendType } }
    setBusy(true)
    setError('')
    setResult(undefined)
    operation.current = request.requestId
    try {
      if (send) {
        const reply = await api.predictInstruction(request)
        if (reply.status === 'error') throw new Error(reply.message)
        if (reply.status === 'ok') {
          setResult(reply.candidates)
          if (reply.receipt) setPreview(current => current && { ...current, receipt: reply.receipt })
          void api.recordPredictionUsage?.(request.requestId, 'shown')
        } else setStatus(reply.status === 'empty' ? uiText('没有可靠建议') : uiText('已取消'))
      } else setPreview(await api.previewInstructionPrediction(request))
    } catch (err) { setError(errorText(err)) }
    finally { operation.current = null; setBusy(false) }
  }
  const text = policy.prompts?.[name] ?? effective.prompts[name] ?? predictionPrompts[name]
  const prompt = (value?: string) => {
    const prompts = { ...policy.prompts }
    if (value === undefined) delete prompts[name]
    else prompts[name] = value
    change({ prompts: Object.keys(prompts).length ? prompts : undefined })
  }
  return <>
    {scope && !plugin && <ConversationModelSettings key={scope} scopeKey={scope}
      workspacePath={path ?? undefined} sessionId={sessionId ?? undefined} disabled={busy || !!draft}
      beforeSave={() => window.workbench.reviewPredictionLearning({
        kind: scope.startsWith('session:') ? 'session' : 'workspace', sessionId, workspacePath: path, action: 'inspect',
      })} />}
    <fieldset disabled={busy}>
      {!plugin && <PredictionInputs policy={policy} effective={effective} scoped={!!scope} change={change} />}
      <div className="hbs-pred-grid">
        {(Object.keys(labels) as Choice[]).filter(key => plugin ? !['profileScope', 'contextMode', 'environmentMode', 'reviewMode'].includes(key) : key !== 'route').map(key => {
          const values = predictionChoices[key] as readonly string[]
          const inherited = predictionSettingsForScope({ ...settings, ...scoped({}) }, scope ? path : null,
            scope.startsWith('session:') ? sessionId : null, plugin ? scope.slice(7) : undefined)
          return <label key={key}>{uiText(labels[key][0])}<ThemedSelect aria-label={uiText(labels[key][0])} value={policy[key] ?? ''} onChange={e => change({ [key]: e.target.value || undefined })}>
            <option value="">{scope ? uiText('继承') : uiText('默认')} · {uiText(labels[key][1 + values.indexOf(inherited[key])])}</option>
            {values.map((value, i) => <option key={value} value={value} disabled={plugin && value === 'session'}>{uiText(labels[key][i+1])}</option>)}
          </ThemedSelect></label>
        })}
        <label>{uiText('候选数量')}<input type="number" min="1" step="1" value={policy.count ?? ''} placeholder={String(effective.count ?? (plugin ? uiText('按场景') : 3))}
          onChange={event => change({ count: event.target.value ? event.target.valueAsNumber : undefined })} /></label>
        <label>{uiText('单次输入预算')}<input type="number" min="1" step="1" placeholder={effective.inputBudget ? String(effective.inputBudget) : uiText('未指定 · Token')}
          value={policy.inputBudget ?? ''} onChange={event => change({ inputBudget: event.target.value ? event.target.valueAsNumber : undefined })} /></label>
      </div>
      <div className="hbs-pred-grid">
        {(Object.keys(switches) as (keyof typeof switches)[]).filter(key => key === 'includePersonalStyle' ? !!scope
          : plugin ? key !== 'chatEnabled' : !scope || key !== 'pluginEnabled').map(key =>
          <label key={key}>{uiText(switches[key])}<button type="button" role="switch" aria-label={uiText(switches[key])} aria-checked={effective[key]}
            disabled={!settings.enabled && key !== 'localOnly' || Boolean(scope && (key === 'localOnly' ? settings.policy?.localOnly : settings.policy?.[key] === false))}
            onClick={() => change({ ...(key === 'learningEnabled' && { profileEnabled: effective.profileEnabled }), [key]: !effective[key] })} /></label>)}
      </div>
      {plugin && <label className="wide">{uiText('补充偏好')}<input value={policy.guidance ?? ''}
        onChange={event => change({ guidance: event.target.value || undefined })} /></label>}
      {!plugin && <label className="wide">{uiText('提炼降噪')}<input placeholder={effective.noiseGuidance || uiText('例如，忽略口头填充词，保留明确的纠正')} value={policy.noiseGuidance ?? ''}
        onChange={event => change({ noiseGuidance: event.target.value || undefined })} /></label>}
      <div className="hbs-pred-actions"><ThemedSelect aria-label={uiText('指令模块')} value={name} onChange={event => setName(event.target.value as PredictionPromptName)}>
        {(Object.keys(names) as PredictionPromptName[]).filter(item => !plugin || item !== 'profile').map(item => <option value={item} key={item}>{uiText(names[item])}</option>)}
      </ThemedSelect><small>{policy.prompts?.[name] !== undefined ? uiText('本范围已修改') : effective.prompts[name] ? uiText('继承上级') : uiText('内置指令')}</small>
        <button type="button" onClick={() => void navigator.clipboard.writeText(text).then(() => setStatus(uiText('已复制')), err => setError(errorText(err)))}>{uiText('复制')}</button>
        <button type="button" disabled={policy.prompts?.[name] === undefined} onClick={() => prompt()}>{scope ? uiText('恢复继承') : uiText('恢复默认')}</button>
      </div>
      <textarea aria-label={uiText('预测提示词')} value={text} onChange={event => prompt(event.target.value)} />
      <div className="hbs-pred-actions">
        <button type="button" onClick={() => { invalidate(); edit({ policy: {}, base: settings }) }}>{scope ? uiText('清除本范围覆盖') : uiText('重置策略')}</button>
        {undo && !draft && <button type="button" onClick={() => void save(undo.before, undo.after, true)}>{uiText('撤销修改')}</button>}
        {draft && <button type="button" onClick={() => { edit(null); invalidate() }}>{uiText('放弃修改')}</button>}
        <button type="button" className="primary" disabled={!draft || !text.trim()} onClick={() => draft && void save(policy, draft.base)}>{uiText('保存策略')}</button>
      </div>
      {!plugin && <details className="hbs-pred-preview"><summary>{uiText('本机预览与试运行')}</summary>
        <input aria-label={uiText('测试草稿')} placeholder={uiText('留空预测下一步，也可输入草稿')} value={testDraft} onChange={event => { invalidate(); setTestDraft(event.target.value) }} />
        <div className="hbs-pred-actions">
          <button type="button" disabled={!!draft} onClick={() => void inspect(false)}>{uiText('本机预览')}</button>
          <button type="button" disabled={!!draft || !preview || preview.mode === 'unavailable'} onClick={() => void inspect(true)}>{uiText('试运行一次')}</button>
          <small>{uiText('试运行会消耗模型额度，不会发送消息。')}</small>
        </div>
        {preview && <><strong>{preview.target} {preview.estimate ? uiText(' · 约 {{count}} 输入 Token', { count: preview.estimate }) : ''}</strong>
          <div>{preview.reason}</div><small>{preview.sources.join(' · ')}</small>
          <pre>{preview.systemPrompt + '\n\n' + preview.input}</pre>
          {preview.receipt && <small>{preview.receipt}</small>}</>}
        {result?.map((candidate, index) => <div key={candidate}>{index+1}. {candidate}</div>)}
      </details>}
    </fieldset>
    {status && <small role="status">{status}</small>}{error && <small role="alert">{error}</small>}
  </>
}
