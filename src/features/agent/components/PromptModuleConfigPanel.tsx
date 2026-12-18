// SPDX-License-Identifier: MPL-2.0
import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import type { PersonaSamplingParameters } from '@shared/agents/agentProfiles'
import type { PromptModuleAsset } from '@shared/assets/assetContracts'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import { registerLocaleSourceOverrides } from '@shared/i18n/sourceText'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import './PromptModuleConfigPanel.css'

registerLocaleSourceOverrides('en-US', {
  '生效范围': 'Activation scope',
  '仅在引用链中生效（默认）': 'Referenced only (default)',
  '全局自动注入': 'Global auto-inject',
  '仅当模块被当前预设或插件角色画像引用时参与编译。': 'Evaluated only when referenced by the active preset or plugin session profile.',
  '无需单独引用，命中下方条件时自动拼入任意会话。': 'Auto-injected into matching sessions without explicit preset references.',
  '自适应触发条件': 'Adaptive trigger conditions',
  '始终生效': 'Always active',
  '按条件自动激活': 'Auto-activate by condition',
  '所有条件满足时自动拼入；任一条件未命中时静默跳过（0 Token）。': 'Included when all configured dimensions match; skipped silently (0 tokens) otherwise.',
  '模型与渠道': 'Models & channels',
  '输入模型或渠道通配符，如 gpt-5*、apiProvider:openai': 'Model or channel matcher, e.g. gpt-5*, apiProvider:openai',
  '适用场景与角色画像': 'Scenes & role profiles',
  '输入场景标识，如 chat、slot:pkg/id、profile:pkg/id': 'Scene matcher, e.g. chat, slot:pkg/id, profile:pkg/id',
  '个体与实例标签': 'Entity & instance tags',
  '输入实例标签，如 actor:npc_03、faction:*': 'Instance tag matcher, e.g. actor:npc_03, faction:*',
  '激活时伴随覆盖': 'Overrides when active',
  '未配置': 'Not configured',
  '已配置 {{count}} 项': '{{count}} configured',
  '停用宿主内置块': 'Disable host built-in blocks',
  '采样参数微调（留空继承）': 'Sampling overrides (blank inherits)',
  '添加': 'Add',
  '通用主对话': 'Main chat',
  '秘书': 'Secretary',
  '交互指引': 'Interaction guidance',
  '上下文状态规则': 'Context scope rules',
  '项目记忆指引': 'Project memory guidance',
  '工具调用指引': 'Tool guidance',
  '全局自动': 'Global auto',
  '自动 · {{label}}': 'Auto · {{label}}',
  '自动 · {{count}} 项条件': 'Auto · {{count}} rules',
})

const MODEL_FAMILY_PRESETS = [
  { label: 'DeepSeek', matcher: 'deepseek*' },
  { label: 'Claude', matcher: 'claude*' },
  { label: 'GPT', matcher: 'gpt*' },
  { label: 'Gemini', matcher: 'gemini*' },
] as const

const HOST_BLOCK_OPTIONS = [
  { id: 'narration-guidance', label: '交互指引' },
  { id: 'context-scope', label: '上下文状态规则' },
  { id: 'project-memory-guidance', label: '项目记忆指引' },
  { id: 'tool-action-surface', label: '工具调用指引' },
] as const

const SAMPLING_FIELDS: ReadonlyArray<{
  key: keyof PersonaSamplingParameters
  label: string
  step: string
  min?: number
  max?: number
  integer?: boolean
}> = [
  { key: 'temperature', label: 'Temperature', step: '0.1', min: 0, max: 2 },
  { key: 'topP', label: 'Top P', step: '0.05', min: 0, max: 1 },
  { key: 'topK', label: 'Top K', step: '1', min: 1, integer: true },
  { key: 'frequencyPenalty', label: 'Frequency Penalty', step: '0.1', min: -2, max: 2 },
  { key: 'presencePenalty', label: 'Presence Penalty', step: '0.1', min: -2, max: 2 },
  { key: 'maxOutputTokens', label: '最大输出 Token', step: '256', min: 1, integer: true },
]

function prettyModelMatcher(matcher: string): string {
  const lower = matcher.toLowerCase()
  if (lower === 'deepseek*') return 'DeepSeek'
  if (lower === 'claude*') return 'Claude'
  if (lower === 'gpt*') return 'GPT'
  if (lower === 'gemini*') return 'Gemini'
  return matcher
}

export function summarizePromptModuleConditions(
  asset: Pick<PromptModuleAsset, 'activationScope' | 'modelMatchers' | 'sceneMatchers' | 'tagMatchers'>,
  uiText: (source: string, params?: Record<string, string | number>) => string,
): string | null {
  const models = asset.modelMatchers?.filter(Boolean) ?? []
  const scenes = asset.sceneMatchers?.filter(Boolean) ?? []
  const tags = asset.tagMatchers?.filter(Boolean) ?? []
  const total = models.length + scenes.length + tags.length
  if (total === 0) {
    return asset.activationScope === 'global' ? uiText('全局自动') : null
  }
  if (total === 1) {
    if (models.length === 1) {
      return uiText('自动 · {{label}}', { label: prettyModelMatcher(models[0]!) })
    }
    if (scenes.length === 1) {
      return uiText('自动 · {{label}}', { label: scenes[0]! === 'chat' ? uiText('通用主对话') : scenes[0]! })
    }
    return uiText('自动 · {{label}}', { label: tags[0]! })
  }
  if (models.length === 1 && scenes.length + tags.length > 0) {
    return uiText('自动 · {{label}}', { label: `${prettyModelMatcher(models[0]!)} +${scenes.length + tags.length}` })
  }
  return uiText('自动 · {{count}} 项条件', { count: total })
}

function toggleStringItem(list: readonly string[] | undefined, value: string): string[] | undefined {
  const current = list ?? []
  const next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value]
  return next.length > 0 ? next : undefined
}

function addStringItem(list: readonly string[] | undefined, raw: string): string[] | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return list?.length ? [...list] : undefined
  const current = list ?? []
  if (current.includes(trimmed)) return [...current]
  return [...current, trimmed]
}

export interface PromptModuleConfigPanelProps {
  readonly asset: PromptModuleAsset
  readonly readOnly: boolean
  readonly installedExtensions: readonly InstalledExtension[]
  readonly onChange: (patch: Partial<PromptModuleAsset>) => void
}

export function PromptModuleConfigPanel({
  asset,
  readOnly,
  installedExtensions,
  onChange,
}: PromptModuleConfigPanelProps) {
  const uiText = usePrototypeText()
  const hasConditions = Boolean(
    asset.modelMatchers?.length || asset.sceneMatchers?.length || asset.tagMatchers?.length,
  )
  const [conditionalOpen, setConditionalOpen] = useState(hasConditions)
  const [modelInput, setModelInput] = useState('')
  const [sceneInput, setSceneInput] = useState('')
  const [tagInput, setTagInput] = useState('')

  const overrideCount =
    (asset.disabledPromptBlockIds?.length ?? 0)
    + Object.values(asset.samplingParameters ?? {}).filter((value) => value !== undefined).length
  const [overridesOpen, setOverridesOpen] = useState(overrideCount > 0)

  const scenePresets = useMemo(() => {
    const items: Array<{ label: string; matcher: string }> = [
      { label: uiText('通用主对话'), matcher: 'chat' },
      { label: uiText('秘书'), matcher: 'secretary' },
    ]
    const seen = new Set(items.map((item) => item.matcher))
    for (const ext of installedExtensions) {
      if (!ext.enabled) continue
      for (const profile of ext.contributes.sessionProfiles ?? []) {
        const matcher = `profile:${ext.packageId}/${profile.id}`
        if (seen.has(matcher)) continue
        seen.add(matcher)
        items.push({ label: `${ext.name} · ${profile.name}`, matcher })
      }
      for (const slot of ext.contributes.workspaceSlots ?? []) {
        const matcher = `slot:${ext.packageId}/${slot.id}`
        if (seen.has(matcher)) continue
        seen.add(matcher)
        items.push({ label: slot.name, matcher })
      }
    }
    return items
  }, [installedExtensions, uiText])

  const presetModelMatchers = new Set<string>(MODEL_FAMILY_PRESETS.map((item) => item.matcher))
  const presetSceneMatchers = new Set<string>(scenePresets.map((item) => item.matcher))
  const customModelMatchers = (asset.modelMatchers ?? []).filter((item) => !presetModelMatchers.has(item))
  const customSceneMatchers = (asset.sceneMatchers ?? []).filter((item) => !presetSceneMatchers.has(item))

  const scope = asset.activationScope ?? 'referenced'
  const showConditions = conditionalOpen || hasConditions

  const updateSamplingField = (key: keyof PersonaSamplingParameters, raw: string) => {
    const trimmed = raw.trim()
    const next: PersonaSamplingParameters = { ...(asset.samplingParameters ?? {}) }
    if (!trimmed) {
      delete next[key]
    } else {
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return
      next[key] = key === 'topK' || key === 'maxOutputTokens' ? Math.round(parsed) : parsed
    }
    const cleaned = Object.keys(next).length > 0 ? next : undefined
    onChange({ samplingParameters: cleaned })
  }

  return (
    <div className="hbs-pm-cfg" data-prompt-module-config-panel="true">
      <section className="hbs-pm-cfg-section">
        <div className="hbs-pm-cfg-head">
          <span className="hbs-pm-cfg-title">{uiText('生效范围')}</span>
          <div className="hbs-pm-cfg-seg" role="group" aria-label={uiText('生效范围')}>
            <button
              type="button"
              className="hbs-pm-cfg-seg-btn"
              aria-pressed={scope === 'referenced'}
              disabled={readOnly}
              onClick={() => onChange({ activationScope: 'referenced' })}
            >
              {uiText('仅在引用链中生效（默认）')}
            </button>
            <button
              type="button"
              className="hbs-pm-cfg-seg-btn"
              aria-pressed={scope === 'global'}
              disabled={readOnly}
              onClick={() => onChange({ activationScope: 'global' })}
            >
              {uiText('全局自动注入')}
            </button>
          </div>
        </div>
        <div className="hbs-pm-cfg-desc">
          {scope === 'global'
            ? uiText('无需单独引用，命中下方条件时自动拼入任意会话。')
            : uiText('仅当模块被当前预设或插件角色画像引用时参与编译。')}
        </div>
      </section>

      <section className="hbs-pm-cfg-section">
        <div className="hbs-pm-cfg-head">
          <span className="hbs-pm-cfg-title">{uiText('自适应触发条件')}</span>
          <div className="hbs-pm-cfg-seg" role="group" aria-label={uiText('自适应触发条件')}>
            <button
              type="button"
              className="hbs-pm-cfg-seg-btn"
              aria-pressed={!showConditions}
              disabled={readOnly}
              onClick={() => {
                setConditionalOpen(false)
                onChange({ modelMatchers: undefined, sceneMatchers: undefined, tagMatchers: undefined })
              }}
            >
              {uiText('始终生效')}
            </button>
            <button
              type="button"
              className="hbs-pm-cfg-seg-btn"
              aria-pressed={showConditions}
              disabled={readOnly}
              onClick={() => setConditionalOpen(true)}
            >
              {uiText('按条件自动激活')}
            </button>
          </div>
        </div>
        {showConditions && (
          <>
            <div className="hbs-pm-cfg-desc">
              {uiText('所有条件满足时自动拼入；任一条件未命中时静默跳过（0 Token）。')}
            </div>

            <div className="hbs-pm-cfg-field">
              <span className="hbs-pm-cfg-label">{uiText('模型与渠道')}</span>
              <div className="hbs-pm-cfg-pills">
                {MODEL_FAMILY_PRESETS.map((preset) => {
                  const active = Boolean(asset.modelMatchers?.includes(preset.matcher))
                  return (
                    <button
                      key={preset.matcher}
                      type="button"
                      className="hbs-pm-cfg-pill"
                      aria-pressed={active}
                      disabled={readOnly}
                      onClick={() => onChange({ modelMatchers: toggleStringItem(asset.modelMatchers, preset.matcher) })}
                    >
                      {preset.label}
                    </button>
                  )
                })}
                {customModelMatchers.map((matcher) => (
                  <span key={matcher} className="hbs-pm-cfg-tag">
                    <span>{matcher}</span>
                    {!readOnly && (
                      <button
                        type="button"
                        className="hbs-pm-cfg-tag-rm"
                        aria-label={`${uiText('移除')} ${matcher}`}
                        onClick={() => onChange({ modelMatchers: toggleStringItem(asset.modelMatchers, matcher) })}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && (
                <div className="hbs-pm-cfg-input-row">
                  <input
                    type="text"
                    className="hbs-pm-cfg-input"
                    value={modelInput}
                    placeholder={uiText('输入模型或渠道通配符，如 gpt-5*、apiProvider:openai')}
                    aria-label={uiText('模型与渠道')}
                    onChange={(event) => setModelInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && modelInput.trim()) {
                        event.preventDefault()
                        onChange({ modelMatchers: addStringItem(asset.modelMatchers, modelInput) })
                        setModelInput('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="hbs-pm-cfg-add-btn"
                    disabled={!modelInput.trim()}
                    onClick={() => {
                      onChange({ modelMatchers: addStringItem(asset.modelMatchers, modelInput) })
                      setModelInput('')
                    }}
                  >
                    {uiText('添加')}
                  </button>
                </div>
              )}
            </div>

            <div className="hbs-pm-cfg-field">
              <span className="hbs-pm-cfg-label">{uiText('适用场景与角色画像')}</span>
              <div className="hbs-pm-cfg-pills">
                {scenePresets.map((preset) => {
                  const active = Boolean(asset.sceneMatchers?.includes(preset.matcher))
                  return (
                    <button
                      key={preset.matcher}
                      type="button"
                      className="hbs-pm-cfg-pill"
                      aria-pressed={active}
                      disabled={readOnly}
                      onClick={() => onChange({ sceneMatchers: toggleStringItem(asset.sceneMatchers, preset.matcher) })}
                    >
                      {preset.label}
                    </button>
                  )
                })}
                {customSceneMatchers.map((matcher) => (
                  <span key={matcher} className="hbs-pm-cfg-tag">
                    <span>{matcher}</span>
                    {!readOnly && (
                      <button
                        type="button"
                        className="hbs-pm-cfg-tag-rm"
                        aria-label={`${uiText('移除')} ${matcher}`}
                        onClick={() => onChange({ sceneMatchers: toggleStringItem(asset.sceneMatchers, matcher) })}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {!readOnly && (
                <div className="hbs-pm-cfg-input-row">
                  <input
                    type="text"
                    className="hbs-pm-cfg-input"
                    value={sceneInput}
                    placeholder={uiText('输入场景标识，如 chat、slot:pkg/id、profile:pkg/id')}
                    aria-label={uiText('适用场景与角色画像')}
                    onChange={(event) => setSceneInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && sceneInput.trim()) {
                        event.preventDefault()
                        onChange({ sceneMatchers: addStringItem(asset.sceneMatchers, sceneInput) })
                        setSceneInput('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="hbs-pm-cfg-add-btn"
                    disabled={!sceneInput.trim()}
                    onClick={() => {
                      onChange({ sceneMatchers: addStringItem(asset.sceneMatchers, sceneInput) })
                      setSceneInput('')
                    }}
                  >
                    {uiText('添加')}
                  </button>
                </div>
              )}
            </div>

            <div className="hbs-pm-cfg-field">
              <span className="hbs-pm-cfg-label">{uiText('个体与实例标签')}</span>
              {(asset.tagMatchers?.length ?? 0) > 0 && (
                <div className="hbs-pm-cfg-pills">
                  {(asset.tagMatchers ?? []).map((matcher) => (
                    <span key={matcher} className="hbs-pm-cfg-tag">
                      <span>{matcher}</span>
                      {!readOnly && (
                        <button
                          type="button"
                          className="hbs-pm-cfg-tag-rm"
                          aria-label={`${uiText('移除')} ${matcher}`}
                          onClick={() => onChange({ tagMatchers: toggleStringItem(asset.tagMatchers, matcher) })}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              {!readOnly && (
                <div className="hbs-pm-cfg-input-row">
                  <input
                    type="text"
                    className="hbs-pm-cfg-input"
                    value={tagInput}
                    placeholder={uiText('输入实例标签，如 actor:npc_03、faction:*')}
                    aria-label={uiText('个体与实例标签')}
                    onChange={(event) => setTagInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && tagInput.trim()) {
                        event.preventDefault()
                        onChange({ tagMatchers: addStringItem(asset.tagMatchers, tagInput) })
                        setTagInput('')
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="hbs-pm-cfg-add-btn"
                    disabled={!tagInput.trim()}
                    onClick={() => {
                      onChange({ tagMatchers: addStringItem(asset.tagMatchers, tagInput) })
                      setTagInput('')
                    }}
                  >
                    {uiText('添加')}
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </section>

      <section className="hbs-pm-cfg-section">
        <button
          type="button"
          className="hbs-pm-cfg-collapse-btn"
          aria-expanded={overridesOpen}
          onClick={() => setOverridesOpen((value) => !value)}
        >
          <span className="hbs-pm-cfg-collapse-left">
            {overridesOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            <span>{uiText('激活时伴随覆盖')}</span>
          </span>
          <span className="hbs-pm-cfg-collapse-summary">
            {overrideCount > 0 ? uiText('已配置 {{count}} 项', { count: overrideCount }) : uiText('未配置')}
          </span>
        </button>

        {overridesOpen && (
          <>
            <div className="hbs-pm-cfg-field">
              <span className="hbs-pm-cfg-label">{uiText('停用宿主内置块')}</span>
              <div className="hbs-pm-cfg-pills">
                {HOST_BLOCK_OPTIONS.map((option) => {
                  const active = Boolean(asset.disabledPromptBlockIds?.includes(option.id))
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className="hbs-pm-cfg-pill"
                      aria-pressed={active}
                      disabled={readOnly}
                      onClick={() =>
                        onChange({
                          disabledPromptBlockIds: toggleStringItem(asset.disabledPromptBlockIds, option.id),
                        })
                      }
                    >
                      {uiText(option.label)}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="hbs-pm-cfg-field">
              <span className="hbs-pm-cfg-label">{uiText('采样参数微调（留空继承）')}</span>
              <div className="hbs-pm-cfg-sampling-grid">
                {SAMPLING_FIELDS.map((field) => {
                  const val = asset.samplingParameters?.[field.key]
                  return (
                    <div key={field.key} className="hbs-pm-cfg-sampling-item">
                      <label htmlFor={`pm-samp-${field.key}`}>{uiText(field.label)}</label>
                      <input
                        id={`pm-samp-${field.key}`}
                        type="number"
                        className="hbs-pm-cfg-input"
                        step={field.step}
                        min={field.min}
                        max={field.max}
                        disabled={readOnly}
                        placeholder="—"
                        value={val === undefined ? '' : String(val)}
                        onChange={(event) => updateSamplingField(field.key, event.target.value)}
                      />
                    </div>
                  )
                })}
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  )
}
