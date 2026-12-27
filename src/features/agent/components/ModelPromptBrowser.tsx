// SPDX-License-Identifier: MPL-2.0
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { officialFamilyDefault, prepareModelTuning, type ModelTuningRule, type ModelTuningSettings, type ModelTuningUpdate } from '@shared/prompts/modelTuning'
import { renderModelPromptSection, requiresBrowserControl, type ModelPromptSection } from '@shared/prompts/officialModelPrompts'
import { estimateUtf8Tokens } from '@shared/runtime/tokenEstimate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { changeFamily, changeModel, promptModelGroups as groups } from '../modelPromptCatalog'
import { modelFamilyName, promptScopeLabels } from '../modelTuningPresentation'

const topics = {
  calculation: '数值核算',
  research: '何时停止检索',
  verification: '代码验证',
  plainLanguage: '直白表达',
} as const

function estimatePassages(parts: readonly ModelPromptSection[]) {
  const count = (items: readonly ModelPromptSection[]) =>
    estimateUtf8Tokens(items.map(renderModelPromptSection).join('\n\n')).toLocaleString()
  const base = parts.filter(part => part.scope !== 'main' && !requiresBrowserControl(part.scope))
  return base.length === parts.length ? count(parts) : `${count(base)}–${count(parts)}`
}

function PromptSource({ part }: { part: ModelPromptSection }) {
  return (
    <pre className="hbs-runtime-dlg-source" lang={/[\u4e00-\u9fff]/u.test(part.content) ? 'zh-CN' : 'en'}>
      {part.condition && <strong>{part.condition}</strong>}{part.content}
    </pre>
  )
}

const sectionLabels: Record<string, string> = {
  interaction: '交互验证', viewports: '多端布局', conventions: '代码风格', reviewTests: '审查与补测',
  reference: '对照参考图', dependencies: '操作顺序', hypotheses: '修正假设',
  judgment: '独立判断', feedback: '回应质疑与纠错', recovery: '受阻时复核假设',
  audience: '代写与编辑', delivery: '核对交付要求', explanation: '解释技术细节', evidence: '验证依据',
  compatibility: '兼容性与状态一致性', simplicity: '复用与简化', engineering: '工程判断',
  interface: '交互与信息呈现', layout: '布局稳定性', continuity: '中断后核对任务',
}

function PromptSectionsList({ name, enabled, sections, excluded, busy, onChange }: {
  name: string
  enabled: boolean
  sections: readonly ModelPromptSection[]
  excluded: readonly string[]
  busy: boolean
  onChange: (next: string[]) => void
}) {
  const text = usePrototypeText()
  return <>
    {!enabled && <div className="hbs-runtime-dlg-hint">{text('型号开关已关闭，以下设置暂不生效。')}</div>}
    {sections.map(part => {
      const active = !excluded.includes(part.id)
      const title = text(sectionLabels[part.id] ?? part.source)
      const scope = part.scope ? promptScopeLabels[part.scope] : '通用协作'
      const hint = requiresBrowserControl(part.scope) ? text('仅在浏览器控制工具可用时发送。') : undefined
      return (
        <div key={part.id} className="hbs-gpt-section">
          <details>
            <summary>
              <span>{title}</span>
              <span className="hbs-runtime-dlg-toolbar-sub" data-hbs-tooltip={hint}>{text(scope)}</span>
              <span className="hbs-runtime-dlg-toolbar-sub">~{estimateUtf8Tokens(renderModelPromptSection(part)).toLocaleString()} tok</span>
            </summary>
            <div className="hbs-runtime-dlg-hint">
              {part.url ? <a href={part.url} target="_blank" rel="noopener noreferrer">{part.source} ↗</a> : part.source}
              {hint && <div>{hint}</div>}
            </div>
            <PromptSource part={part} />
          </details>
          <button type="button" role="switch" aria-checked={active} disabled={busy}
            className="hbs-runtime-dlg-switch-track"
            aria-label={text('启用 {{model}} 的{{section}}', { model: name, section: title })}
            onClick={() => onChange(active ? [...excluded, part.id] : excluded.filter(id => id !== part.id))}>
            <span className="hbs-runtime-dlg-switch-thumb" />
          </button>
        </div>
      )
    })}
  </>
}

export function ModelPromptBrowser({ settings, family, expanded, onExpand, onFamily, legacy, onCloseLegacy, onUpdate, saving, status }: {
  settings: ModelTuningSettings | null
  family: string
  onFamily: (id: string) => void
  expanded: string | null
  onExpand: (id: string | null) => void
  legacy: readonly { rule: ModelTuningRule; index: number }[]
  onCloseLegacy: () => void
  onUpdate: (patch: ModelTuningUpdate) => void
  saving: boolean
  status: { tone: 'ok' | 'error'; text: string } | null
}) {
  const text = usePrototypeText()
  const selected = groups.has(family) ? family : 'gpt'
  const rows = groups.get(selected) ?? []
  const familyEnabled = settings && rows[0] ? officialFamilyDefault(settings, rows[0].original) : false
  const familyName = modelFamilyName(selected)

  return (
    <div className="hbs-runtime-dlg hbs-model-prompts">
      <nav className="hbs-runtime-dlg-nav" aria-label={text('模型家族')}>
        {[...groups].map(([key, models]) => (
          <button type="button" key={key} className="hbs-runtime-dlg-nav-item"
            aria-pressed={key === selected} aria-label={modelFamilyName(key)}
            onClick={() => onFamily(key)}>
            <span className="hbs-runtime-dlg-nav-item-name">{modelFamilyName(key)}</span>
            <span className="hbs-runtime-dlg-nav-meta">{models.length}</span>
          </button>
        ))}
      </nav>
      <div className="hbs-runtime-dlg-main">
        <div className="hbs-runtime-dlg-toolbar">
          <div className="hbs-runtime-dlg-toolbar-left">
            <span className="hbs-runtime-dlg-toolbar-title">{modelFamilyName(selected)}</span>
            <span className="hbs-runtime-dlg-toolbar-sub">{text('{{count}} 个型号', { count: rows.length })}</span>
          </div>
          <span className="hbs-runtime-dlg-switch" data-hbs-tooltip={text('跟随家族设置，已单独设置的型号除外。')}>
            {text('家族默认')}
            <button type="button" role="switch" className="hbs-runtime-dlg-switch-track"
              aria-label={text('启用 {{name}} 家族的官方提示词', { name: familyName })}
              aria-checked={familyEnabled} disabled={!settings || saving}
              onClick={() => settings && onUpdate(changeFamily(settings, selected, !familyEnabled))}>
              <span className="hbs-runtime-dlg-switch-thumb" />
            </button>
          </span>
        </div>
        {status && <div role={status.tone === 'error' ? 'alert' : 'status'}
          className={`hbs-runtime-dlg-banner is-${status.tone}`}>{status.text}</div>}
        <div className="hbs-model-prompts-list" key={legacy.length ? 'legacy' : selected}>
          {legacy.length > 0 && <section className="hbs-model-legacy">
            <div className="hbs-model-prompts-row">
              <strong>{text('旧配置')}</strong>
              <button type="button" className="hbs-runtime-dlg-icon-btn" aria-label={text('关闭')} onClick={onCloseLegacy}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="hbs-runtime-dlg-hint">{text('旧配置仍按原有条件生效，可在此停用。新指令请在提示词模块中设置。')}</div>
            {legacy.map(({ rule, index }) => {
              const name = rule.modelMatchers.join(', ')
              return <div className="hbs-gpt-section" key={index}>
                <details>
                  <summary>{name}</summary>
                  <pre className="hbs-runtime-dlg-source">{JSON.stringify(rule, null, 2)}</pre>
                </details>
                <button type="button" role="switch" className="hbs-runtime-dlg-switch-track"
                  aria-label={text('启用旧规则 {{name}}', { name })} aria-checked={rule.enabled !== false} disabled={saving}
                  onClick={() => onUpdate({ legacyRuleToggle: { id: rule.id, index, enabled: rule.enabled === false } })}>
                  <span className="hbs-runtime-dlg-switch-thumb" />
                </button>
              </div>
            })}
          </section>}
          {rows.map(({ id, name, original }) => {
            const selection = settings && prepareModelTuning(settings, { model: id })
            const enabled = selection?.officialEnabled ?? false
            const excluded = selection?.excluded ?? []
            const sections: readonly ModelPromptSection[] = 'sections' in original ? original.sections : [original]
            const active = sections.filter(part => !excluded.includes(part.id))
            const scope = active.every(part => part.scope === active[0]?.scope) ? active[0]?.scope : undefined
            const hint = scope === 'main' ? text('仅在主会话中加入，子任务和独立助手不使用。')
              : sections.some(part => part.condition) ? text('HBS 在原文前加上适用条件，模型根据任务判断何时使用。') : undefined
            const browserParts = active.filter(part => requiresBrowserControl(part.scope))
            const tooltip = browserParts.length ? [
              ...(browserParts.length < active.length ? browserParts.map(part => text(sectionLabels[part.id] ?? part.source)) : []),
              text('仅在浏览器控制工具可用时发送。'),
            ].join(' · ') : hint
            const open = expanded === id
            return (
              <div className="hbs-model-prompts-item" key={id}>
                <div className="hbs-model-prompts-row">
                  <button type="button" className="hbs-model-prompts-name" aria-expanded={open}
                    onClick={() => onExpand(open ? null : id)}>
                    {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                    <span>{name}</span>
                    {name !== id && <span className="hbs-model-prompts-id">{id}</span>}
                  </button>
                  {selection?.hasOverride && <span className="hbs-model-override">
                    {text(enabled ? '单独启用' : '单独停用')}
                  </span>}
                  <span className="hbs-runtime-dlg-toolbar-sub" data-hbs-tooltip={tooltip}>
                    {scope && <>{text(promptScopeLabels[scope])} · </>}
                    ~{estimatePassages(active)} tok
                  </span>
                  <button type="button" role="switch" disabled={!settings || saving}
                    className="hbs-runtime-dlg-switch-track" aria-checked={enabled}
                    aria-label={text('启用 {{name}} 的官方提示词', { name })}
                    onClick={() => settings && onUpdate(changeModel(settings, id, { enabled: !enabled }))}>
                    <span className="hbs-runtime-dlg-switch-thumb" />
                  </button>
                </div>
                {open && <div className="hbs-model-prompts-detail">
                  <div className="hbs-model-prompts-origin">
                    <span>{text(original.id === 'gemini-workflows' || original.id === 'glm-code' ? '官方示例'
                      : original.matchers.length > 1 ? '共用指引' : '型号专属')}</span>
                    {'topic' in original && <span>{text(topics[original.topic])}</span>}
                    <a href={original.url} target="_blank" rel="noopener noreferrer" data-hbs-tooltip={text('查看完整来源')}>
                      {original.id === 'gpt' ? text('查看完整来源') : original.source} <span aria-hidden="true">↗</span>
                    </a>
                    {selection?.legacyMatcher && <span>{text('旧规则 · {{name}}', { name: selection.legacyMatcher })}</span>}
                    {selection?.hasOverride && <button type="button" className="hbs-runtime-dlg-nav-add" disabled={saving}
                      onClick={() => settings && onUpdate(changeModel(settings, id, { enabled: 'inherit' }))}>{text('跟随家族')}</button>}
                  </div>
                  {hint && <div className="hbs-runtime-dlg-hint">{hint}</div>}
                  {'sections' in original ? <PromptSectionsList name={name} enabled={enabled} sections={sections} excluded={excluded} busy={!settings || saving}
                    onChange={ids => settings && onUpdate(changeModel(settings, id, { disabledSectionIds: ids }))} />
                    : <PromptSource part={original} />}
                </div>}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
