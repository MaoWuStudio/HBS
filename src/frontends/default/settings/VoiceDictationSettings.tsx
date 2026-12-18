// SPDX-License-Identifier: MPL-2.0
import { useState, type FormEvent } from 'react'
import { Info, Pencil, Trash2 } from 'lucide-react'
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useScopedConfirmation } from '@/components/ui/useScopedConfirmation'
import { ConfiguredModelPicker } from '@/features/chat/models/ConfiguredModelPicker'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { useWorkbenchStore } from '@/store'
import { resolveDictationPolicy, type DictationPolicy, type DictationTerm } from '@shared/contracts/dictationPolicy'

type Props = {
  policy?: DictationPolicy | undefined
  streaming: boolean
  busy: boolean
  save: (policy: DictationPolicy, previous: DictationPolicy) => Promise<boolean>
}

function Toggle({ label, hint, checked, disabled, onToggle }: {
  label: string; hint: string; checked: boolean; disabled: boolean; onToggle: () => void
}) {
  return <div className="hbs-voice-row">
    <span className="hbs-voice-row-label">{label}</span>
    <div className="hbs-voice-row-right">
      <button type="button" className="hbs-voice-subtle-btn" aria-label={hint} data-hbs-tooltip={hint}><Info size={14} /></button>
      <button type="button" role="switch" aria-label={label} className="hbs-voice-toggle"
        aria-checked={checked} disabled={disabled} onClick={onToggle}>
        <span className="hbs-voice-toggle-thumb" />
      </button>
    </div>
  </div>
}

const blank = { from: '', to: '', kind: 'context', source: 'manual', pending: false } as const

export function VoiceDictationSettings({ policy: raw, busy, save, streaming }: Props) {
  const t = usePrototypeText()
  const policy = resolveDictationPolicy(raw)
  const workspaces = useWorkbenchStore(s => s.workspaces)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [draft, setDraft] = useState<DictationTerm>(blank)
  const [editing, setEditing] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [limitsChanged, setLimitsChanged] = useState(false)
  const confirm = useScopedConfirmation({ raw, busy })
  const update = (changes: Partial<DictationPolicy>) => save({ ...policy, ...changes }, policy)
  const { terms } = policy
  const scope = workspaces.find(item => item.id === draft.workspaceId && item.path === draft.workspacePath)
  const reset = () => { setDraft(blank); setEditing(null); setError('') }
  const replace = async (next: readonly DictationTerm[]) => {
    if (await update({ terms: next })) reset()
  }
  const remove = async (index: number) => {
    if (await confirm('remove-term', {
      title: t('删除听写词条'), label: t('删除'), tone: 'danger',
      body: t('将永久删除这条规则及其纠正记录。已有录音保持不变。'),
    }, current => !current.busy && current.raw === raw)) await replace(terms.filter((_, i) => i !== index))
  }
  const saveTerm = (event: FormEvent) => {
    event.preventDefault()
    const from = draft.from.trim()
    const to = draft.to.trim()
    if (!to || from === to || !from && (draft.source === 'correction' || draft.kind === 'fixed')) {
      setError(t('请填写目标词。纠正和固定替换需要一个不同的原词。'))
      return
    }
    if (draft.workspaceId && !scope) { setError(t('工作区已改变，请重新选择。')); return }
    const next = { ...draft, from, to, pending: draft.source === 'correction' && !policy.autoApply }
    if (terms.some((term, i) => i !== editing && term.workspaceId === next.workspaceId && from === term.from
      && (term.to === to || term.kind === 'fixed' && next.kind === 'fixed'))) {
      setError(t('已有相同词条或冲突的固定替换，请先检查。'))
      return
    }
    void replace(editing === null ? [...terms, next] : terms.map((item, i) => i === editing ? next : item))
  }
  const saveLimits = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const next = { ...policy, style: String(form.get('style') ?? policy.style) }
    for (const name of ['inputBudget', 'outputBudget'] as const) {
      const value = form.get(name)
      if (value) next[name] = Number(value)
      else delete next[name]
    }
    if (await save(next, policy)) setLimitsChanged(false)
  }
  const active = terms.filter(item => !item.pending).length
  const scopeName = (item: DictationTerm) => item.workspaceId
    ? workspaces.find(ws => ws.id === item.workspaceId && ws.path === item.workspacePath)?.name ?? t('工作区已改变')
    : t('个人')
  return <>
    <div className="hbs-voice-card hbs-dictation-options">
      <div className="hbs-voice-row">
        <div className="hbs-voice-row-main">
          <span className="hbs-voice-row-label">{t('听写模式')}</span>
          <span className="hbs-voice-row-desc">{policy.mode === 'faithful' ? t('不额外调用生成模型')
            : t('整理使用文字，可能产生模型费用。候选仅供采纳。')}</span>
        </div>
        <ThemedSelect className="hbs-voice-select" aria-label={t('听写模式')} disabled={busy} value={policy.mode}
          onChange={event => void update({ mode: event.currentTarget.value as DictationPolicy['mode'] })}>
          <option value="faithful">{t('忠实听写')}</option>
          <option value="natural">{t('自然整理')}</option>
          <option value="polish">{t('表达优化')}</option>
          <option value="intent">{t('意图提取')}</option>
        </ThemedSelect>
      </div>
      {policy.mode !== 'faithful' && <div className="hbs-voice-row">
        <span className="hbs-voice-row-label">{t('整理模型')}</span>
        <button type="button" className="hbs-voice-btn" aria-label={t('选择整理模型')} disabled={busy}
          onClick={event => setAnchor(event.currentTarget)}>
          <span>{policy.model ? policy.model.provider + ' · ' + policy.model.model : t('跟随会话模型')}</span>
        </button>
      </div>}
      {anchor && <ConfiguredModelPicker anchor={anchor} {...(policy.model && { selection: policy.model })}
        onClose={() => setAnchor(null)} onPick={model => {
          setAnchor(null)
          if (!model) void update({ model: null })
          else if (model.providerId) void update({ model: { provider: model.providerId, model: model.modelId } })
        }} />}
      {policy.mode !== 'faithful' && <Toggle label={t('允许远程整理')} checked={policy.allowExternal && !policy.localOnly} disabled={busy}
        hint={t('关闭时仅使用本机整理模型。开启后可将转写文本和许可的提示发送给所选模型，不附原声。识别渠道单独配置。')}
        onToggle={() => void update({ allowExternal: !policy.allowExternal || policy.localOnly, localOnly: policy.allowExternal && !policy.localOnly })} />}
      <details>
        <summary>{t('资料、实时整理与预算')}</summary>
        <Toggle label={t('参考表达画像')} checked={policy.useProfile} disabled={busy}
          hint={t('整理时可参考当前场景允许使用的表达习惯。')} onToggle={() => void update({ useProfile: !policy.useProfile })} />
        <Toggle label={t('允许已授权插件使用听写增强')} checked={policy.allowExtensions} disabled={busy}
          hint={t('插件仍需通过身份和场景校验。插件识别渠道可收到启用的词汇提示。')} onToggle={() => void update({ allowExtensions: !policy.allowExtensions })} />
        <Toggle label={t('实时整理')} checked={policy.realtime} disabled={busy || !policy.realtime && (!streaming || policy.mode === 'faithful' || policy.mode === 'intent')}
          hint={t('需要流式识别及自然整理或表达优化。稳定语段可能产生额外请求及费用。')} onToggle={() => void update({ realtime: !policy.realtime })} />
        <form className="hbs-dictation-fields" onChange={() => setLimitsChanged(true)} onSubmit={event => void saveLimits(event)}>
          <label>{t('表达偏好')}<input name="style" className="hbs-voice-dict-input" placeholder={t('如自然、专业')} defaultValue={policy.style} /></label>
          {(['inputBudget', 'outputBudget'] as const).map(name => <label key={name}>
            {name === 'inputBudget' ? t('输入预算（Token）') : t('输出预算（Token）')}
            <input name={name} className="hbs-voice-dict-input" type="number" min="1" step="1" placeholder={t('自动')} defaultValue={policy[name]} />
          </label>)}
          <button type="submit" className="hbs-voice-btn" disabled={busy || !limitsChanged}>{t('保存偏好与预算')}</button>
        </form>
      </details>
    </div>
    <div className="hbs-voice-card hbs-dictation-options">
      <Toggle label={t('使用术语与纠正')} checked={policy.useDictionary} disabled={busy}
        hint={t('已确认的个人词和本项目词会提示给适用的识别渠道（可能为远程）及整理模型。语音词典保留独立设置。')}
        onToggle={() => void update({ useDictionary: !policy.useDictionary })} />
      <details>
        <summary>{t('管理术语与纠正')} · {t('已加入')} {active} · {t('待确认')} {terms.length - active}</summary>
        <Toggle label={t('记录明确纠正')} checked={policy.collectCorrections} disabled={busy}
          hint={t('只保存你在此提交的原词和目标词。不会从普通草稿、录音或任何一次改口自动收集。')}
          onToggle={() => void update({ collectCorrections: !policy.collectCorrections })} />
        <Toggle label={t('自动加入新纠正')} checked={policy.autoApply} disabled={busy || !policy.collectCorrections && !policy.autoApply}
          hint={t('仅对之后提交的纠正生效。关闭时需要先确认才能使用。')} onToggle={() => void update({ autoApply: !policy.autoApply })} />
        <form onSubmit={saveTerm}>
          <div className="hbs-dictation-fields">
            <label>{t('适用范围')}
              <ThemedSelect className="hbs-voice-select" value={draft.workspaceId ?? ''} onChange={event => {
                const target = workspaces.find(item => item.id === event.currentTarget.value)
                setDraft({ from: draft.from, to: draft.to, kind: draft.kind, pending: draft.pending, source: draft.source,
                  ...(target && { workspaceId: target.id, workspacePath: target.path }) })
              }}>
                <option value="">{t('个人')}</option>
                {draft.workspaceId && !scope && <option value={draft.workspaceId} disabled>{t('工作区已改变')}</option>}
                {workspaces.map(item => <option key={item.id} value={item.id}>{item.name} · {item.path}</option>)}
              </ThemedSelect>
            </label>
            <label>{t('来源')}
              <ThemedSelect className="hbs-voice-select" value={draft.source}
                onChange={event => setDraft({ ...draft, source: event.currentTarget.value as DictationTerm['source'] })}>
                <option value="manual">{t('手动词条')}</option>
                <option value="correction" disabled={!policy.collectCorrections}>{t('明确纠正')}</option>
              </ThemedSelect>
            </label>
            <label>{t('处理方式')}
              <ThemedSelect className="hbs-voice-select" value={draft.kind}
                onChange={event => setDraft({ ...draft, kind: event.currentTarget.value as DictationTerm['kind'] })}>
                <option value="context">{t('按语境判断')}</option>
                <option value="fixed">{t('固定替换')}</option>
              </ThemedSelect>
            </label>
            <label>{t('原词')}<input value={draft.from} className="hbs-voice-dict-input" placeholder={t('纯术语可留空')}
              onChange={event => setDraft({ ...draft, from: event.target.value })} /></label>
            <label>{t('目标词')}<input value={draft.to} required className="hbs-voice-dict-input"
              onChange={event => setDraft({ ...draft, to: event.target.value })} /></label>
            <div className="hbs-voice-row-right">
              {editing !== null && <button type="button" className="hbs-voice-btn" disabled={busy} onClick={reset}>{t('取消')}</button>}
              <button type="submit" className="hbs-voice-btn" disabled={busy || draft.source === 'correction' && !policy.collectCorrections}>
                {editing === null ? t('添加词条') : t('保存词条')}</button>
            </div>
          </div>
          {draft.kind === 'fixed' && <p className="hbs-voice-row-desc">{t('忠实听写也可本地替换完整词。遇到近名、改口或数字等冲突时保留原文。')}</p>}
          {error && <p className="hbs-voice-recording-error" role="alert">{error}</p>}
        </form>
        {terms.map((term, i) => <div className="hbs-voice-row" key={i}>
          <div className="hbs-voice-row-main">
            <span className="hbs-voice-row-label">{term.from && term.from + ' → '}{term.to}</span>
            <span className="hbs-voice-row-desc"><span data-hbs-tooltip={term.workspacePath} tabIndex={term.workspacePath ? 0 : undefined}>{scopeName(term)}</span>
              {' · '}{term.source === 'manual' ? t('手动词条') : t('明确纠正')}
              {' · '}{term.kind === 'fixed' ? t('固定替换') : t('按语境判断')}{term.pending && ' · ' + t('待确认')}</span>
          </div>
          <div className="hbs-voice-row-right">
            {term.source === 'correction' && <button type="button" disabled={busy || editing !== null} className="hbs-voice-btn"
              onClick={() => void replace(terms.map((item, n) => n === i ? { ...item, pending: !item.pending } : item))}>
              {term.pending ? t('确认加入') : t('撤回')}</button>}
            <button type="button" className="hbs-voice-mini-btn" disabled={busy || editing !== null} aria-label={t('编辑词条')}
              onClick={() => { setDraft(term); setEditing(i); setError('') }}><Pencil size={13} /></button>
            <button type="button" className="hbs-voice-mini-btn" disabled={busy || editing !== null} aria-label={t('删除词条')}
              onClick={() => void remove(i)}><Trash2 size={13} /></button>
          </div>
        </div>)}
      </details>
    </div>
  </>
}
