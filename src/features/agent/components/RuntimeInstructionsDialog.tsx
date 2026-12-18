// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, Plus, Trash2, WrapText, X } from 'lucide-react'
import type { AgentContextPreviewSection } from '@shared/agents/agentContextPreview'
import type { PersonaSamplingParameters } from '@shared/agents/agentProfiles'
import type { ModelTuningRule, ModelTuningSettings } from '@shared/prompts/modelTuning'
import { registerLocaleSourceOverrides } from '@shared/i18n/sourceText'
import { ConfigurationTemplate } from '@/frontends/default/templates/ConfigurationTemplate'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { useCopyFeedback } from '@/hooks/useCopyFeedback'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { downloadAgentJson } from '../prototypeAgentResources'
import './RuntimeInstructionsDialog.css'

registerLocaleSourceOverrides('en-US', {
  '运行时指令与模型适配': 'Runtime instructions & model adaptation',
  '宿主运行指令': 'Host runtime instructions',
  '全局模型自适应规则': 'Global model adaptation rules',
  '新建规则': 'New rule',
  '导入 JSON': 'Import JSON',
  '导出 JSON': 'Export JSON',
  '已停用': 'Disabled',
  '已特调': 'Tuned',
  '默认开启': 'Default',
  '启用此宿主指令': 'Enable this host instruction',
  '启用此规则': 'Enable rule',
  '内置家族默认指引': 'Built-in family guidance',
  '模型与渠道匹配条件': 'Model & channel matchers',
  '表达与执行风格': 'Style & execution traits',
  '自然人话': 'Natural tone',
  '去八股精简': 'Concise, no boilerplate',
  '强执行防偷懒': 'Proactive execution',
  '停用宿主内置块': 'Disable host blocks for this rule',
  '补充指令正文': 'Additional instructions',
  '针对匹配模型的补充表达或行为指引…': 'Additional behavioral or style instructions for matched models...',
  '采样参数覆盖（留空继承）': 'Sampling overrides (blank inherits)',
  '保存规则': 'Save rule',
  '恢复默认': 'Reset to default',
  '删除规则': 'Delete rule',
  '已保存': 'Saved',
  '已导入调优配置': 'Model tuning imported',
  '当前块已被停用，不会计入运行时 Token，也不会发往模型。': 'This block is disabled and excluded from runtime tokens and model requests.',
  '规则标识': 'Rule ID',
  '匹配条件不能为空。': 'At least one matcher is required.',
})

interface FamilyPreset {
  readonly id: string
  readonly title: string
  readonly matchers: readonly string[]
  readonly builtinPreview: string
}

const FAMILY_PRESETS: readonly FamilyPreset[] = [
  {
    id: 'family:deepseek',
    title: 'DeepSeek 家族',
    matchers: ['deepseek*'],
    builtinPreview: '中文协作用直白自然的短句。遇到疑点，先用工具查证，再按结果继续。用连贯的段落讲清重点。',
  },
  {
    id: 'family:claude',
    title: 'Claude 家族',
    matchers: ['claude*', 'sonnet*', 'opus*', 'haiku*', '*.claude-*'],
    builtinPreview: '从用户关心的实质问题说起。像同事一样平实交流，有不同判断时直接说明依据。',
  },
  {
    id: 'family:gpt',
    title: 'GPT 家族',
    matchers: ['gpt*', 'o1*', 'o3*', 'o4*'],
    builtinPreview: '在已授权范围内直接完成工作并验证结果。用自然的段落说明具体变化，列表留给确实需要并列的内容。',
  },
  {
    id: 'family:gemini',
    title: 'Gemini 家族',
    matchers: ['gemini*'],
    builtinPreview: '直接回应当前任务。',
  },
]

const FAMILY_PRESET_IDS = new Set(FAMILY_PRESETS.map((item) => item.id))

const TRAIT_OPTIONS = [
  { id: 'natural_human_tone', label: '自然人话' },
  { id: 'concise_no_boilerplate', label: '去八股精简' },
  { id: 'proactive_execution', label: '强执行防偷懒' },
] as const

const HOST_BLOCK_OPTIONS = [
  { id: 'narration-guidance', label: '交互指引' },
  { id: 'context-scope', label: '上下文状态规则' },
  { id: 'project-memory-guidance', label: '项目记忆指引' },
  { id: 'tool-action-surface', label: '工具调用指引' },
] as const

type SelectedNav =
  | { kind: 'host'; id: string }
  | { kind: 'rule'; id: string }

interface RuleDraft {
  id: string
  isNew: boolean
  isFamily: boolean
  enabled: boolean
  builtinFamilyEnabled: boolean
  modelMatchers: string[]
  traits: Partial<Record<'natural_human_tone' | 'concise_no_boilerplate' | 'proactive_execution', boolean>>
  disabledPromptBlockIds: string[]
  customInstructions: string
  samplingParameters: PersonaSamplingParameters
}

function buildRuleDraft(ruleId: string, settings: ModelTuningSettings | null): RuleDraft {
  const family = FAMILY_PRESETS.find((item) => item.id === ruleId)
  const existing = settings?.rules.find((rule) => rule.id === ruleId)
  if (existing) {
    return {
      id: existing.id,
      isNew: false,
      isFamily: Boolean(family),
      enabled: existing.enabled !== false,
      builtinFamilyEnabled: existing.builtinFamilyEnabled !== false,
      modelMatchers: [...existing.modelMatchers],
      traits: { ...(existing.traits ?? {}) },
      disabledPromptBlockIds: [...(existing.disabledPromptBlockIds ?? [])],
      customInstructions: existing.customInstructions ?? '',
      samplingParameters: { ...(existing.samplingParameters ?? {}) },
    }
  }
  if (family) {
    return {
      id: family.id,
      isNew: false,
      isFamily: true,
      enabled: true,
      builtinFamilyEnabled: true,
      modelMatchers: [...family.matchers],
      traits: {},
      disabledPromptBlockIds: [],
      customInstructions: '',
      samplingParameters: {},
    }
  }
  return {
    id: ruleId,
    isNew: true,
    isFamily: false,
    enabled: true,
    builtinFamilyEnabled: true,
    modelMatchers: [],
    traits: {},
    disabledPromptBlockIds: [],
    customInstructions: '',
    samplingParameters: {},
  }
}

export interface RuntimeInstructionsDialogProps {
  readonly instructions: readonly AgentContextPreviewSection[]
  readonly onChanged?: () => void
  readonly onClose: () => void
}

export function RuntimeInstructionsDialog({
  instructions,
  onChanged,
  onClose,
}: RuntimeInstructionsDialogProps) {
  const uiText = usePrototypeText()
  const uiTextRef = useRef(uiText)
  uiTextRef.current = uiText
  useNativeSurfaceOverlay(true)

  const [settings, setSettings] = useState<ModelTuningSettings | null>(null)
  const [selected, setSelected] = useState<SelectedNav>(() =>
    instructions[0]
      ? { kind: 'host', id: instructions[0].id }
      : { kind: 'rule', id: FAMILY_PRESETS[0]!.id },
  )
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null)
  const [matcherInput, setMatcherInput] = useState('')
  const [wrap, setWrap] = useState(true)
  const [saving, setSaving] = useState(false)
  const [statusMessage, setStatusMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)

  const loadSettings = useCallback(async () => {
    const reader = window.workbench?.getModelTuning
    if (!reader) return
    try {
      const next = await reader()
      setSettings(next)
    } catch (failure) {
      setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    }
  }, [])

  useEffect(() => {
    void loadSettings()
    const unsubscribe = window.workbench?.onAgentConfigurationChanged?.(() => {
      void loadSettings()
    })
    return () => {
      unsubscribe?.()
    }
  }, [loadSettings])

  const customRules = useMemo(
    () => (settings?.rules ?? []).filter((rule) => !FAMILY_PRESET_IDS.has(rule.id)),
    [settings],
  )

  const selectedHost = selected.kind === 'host'
    ? instructions.find((item) => item.id === selected.id) ?? instructions[0] ?? null
    : null

  const { copied, copy } = useCopyFeedback(selectedHost?.content ?? '')

  const selectRule = (ruleId: string) => {
    setSelected({ kind: 'rule', id: ruleId })
    setRuleDraft(buildRuleDraft(ruleId, settings))
    setMatcherInput('')
    setStatusMessage(null)
  }

  const startNewRule = () => {
    const id = `rule-${crypto.randomUUID().slice(0, 8)}`
    const fresh: RuleDraft = {
      id,
      isNew: true,
      isFamily: false,
      enabled: true,
      builtinFamilyEnabled: true,
      modelMatchers: [],
      traits: {},
      disabledPromptBlockIds: [],
      customInstructions: '',
      samplingParameters: {},
    }
    setSelected({ kind: 'rule', id })
    setRuleDraft(fresh)
    setMatcherInput('')
    setStatusMessage(null)
  }

  const disabledHostIds = useMemo(() => {
    const fromSettings = settings?.disabledHostPromptBlockIds ?? []
    const fromInstructions = instructions
      .filter((item) => item.toggleable && item.blockId && item.enabled === false)
      .map((item) => item.blockId!)
    return new Set([...fromSettings, ...fromInstructions])
  }, [instructions, settings?.disabledHostPromptBlockIds])

  const toggleHostBlock = async (blockId: string, currentlyEnabled: boolean) => {
    const updater = window.workbench?.updateModelTuning
    if (!updater || saving) return
    setSaving(true)
    setStatusMessage(null)
    try {
      const nextSet = new Set(settings?.disabledHostPromptBlockIds ?? [])
      if (currentlyEnabled) nextSet.add(blockId)
      else nextSet.delete(blockId)
      const updated = await updater({ disabledHostPromptBlockIds: [...nextSet] })
      setSettings(updated)
      onChanged?.()
    } catch (failure) {
      setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setSaving(false)
    }
  }

  const saveRule = async () => {
    if (!ruleDraft || saving) return
    const updater = window.workbench?.updateModelTuning
    if (!updater) return
    const matchers = ruleDraft.modelMatchers.map((item) => item.trim()).filter(Boolean)
    if (matchers.length === 0) {
      setStatusMessage({ tone: 'error', text: uiTextRef.current('匹配条件不能为空。') })
      return
    }
    setSaving(true)
    setStatusMessage(null)
    try {
      const cleanedSampling: PersonaSamplingParameters = {}
      for (const [key, value] of Object.entries(ruleDraft.samplingParameters)) {
        if (typeof value === 'number' && Number.isFinite(value)) {
          cleanedSampling[key as keyof PersonaSamplingParameters] = value
        }
      }
      const nextRule: ModelTuningRule = {
        id: ruleDraft.id,
        modelMatchers: matchers,
        enabled: ruleDraft.enabled,
        ...(ruleDraft.isFamily ? { builtinFamilyEnabled: ruleDraft.builtinFamilyEnabled } : {}),
        ...(Object.keys(ruleDraft.traits).length > 0 ? { traits: ruleDraft.traits } : {}),
        ...(ruleDraft.disabledPromptBlockIds.length > 0
          ? { disabledPromptBlockIds: ruleDraft.disabledPromptBlockIds }
          : {}),
        ...(ruleDraft.customInstructions.trim()
          ? { customInstructions: ruleDraft.customInstructions.trim() }
          : {}),
        ...(Object.keys(cleanedSampling).length > 0 ? { samplingParameters: cleanedSampling } : {}),
      }
      const updated = await updater({ rules: [{ ...nextRule }] })
      setSettings(updated)
      setRuleDraft(buildRuleDraft(ruleDraft.id, updated))
      setStatusMessage({ tone: 'ok', text: uiTextRef.current('已保存') })
      onChanged?.()
    } catch (failure) {
      setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setSaving(false)
    }
  }

  const removeRule = async () => {
    if (!ruleDraft || saving) return
    const updater = window.workbench?.updateModelTuning
    if (!updater) return
    setSaving(true)
    setStatusMessage(null)
    try {
      const updated = await updater({ removeRuleIds: [ruleDraft.id] })
      setSettings(updated)
      if (ruleDraft.isFamily) {
        setRuleDraft(buildRuleDraft(ruleDraft.id, updated))
      } else {
        setRuleDraft(null)
        setSelected(
          instructions[0]
            ? { kind: 'host', id: instructions[0].id }
            : { kind: 'rule', id: FAMILY_PRESETS[0]!.id },
        )
      }
      setStatusMessage({ tone: 'ok', text: uiTextRef.current('已保存') })
      onChanged?.()
    } catch (failure) {
      setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setSaving(false)
    }
  }

  const exportJson = async () => {
    const exporter = window.workbench?.exportModelTuning
    if (!exporter) return
    try {
      const json = await exporter()
      downloadAgentJson('hbs-model-tuning.json', JSON.parse(json))
    } catch (failure) {
      setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    }
  }

  const importJson = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,application/json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      void file.text().then(async (raw) => {
        const validator = window.workbench?.validateModelTuningImport
        const importer = window.workbench?.importModelTuning
        if (!importer) return
        if (validator) {
          const check = await validator(raw)
          if (!check.ok) {
            setStatusMessage({ tone: 'error', text: check.error })
            return
          }
        }
        const imported = await importer(raw)
        if (!imported.ok) {
          setStatusMessage({ tone: 'error', text: imported.error })
          return
        }
        setSettings(imported.settings)
        if (selected.kind === 'rule') {
          setRuleDraft(buildRuleDraft(selected.id, imported.settings))
        }
        setStatusMessage({ tone: 'ok', text: uiTextRef.current('已导入调优配置') })
        onChanged?.()
      }).catch((failure) => {
        setStatusMessage({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
      })
    }
    input.click()
  }

  const updateDraftSampling = (key: keyof PersonaSamplingParameters, raw: string) => {
    if (!ruleDraft) return
    const next: PersonaSamplingParameters = { ...ruleDraft.samplingParameters }
    const trimmed = raw.trim()
    if (!trimmed) {
      delete next[key]
    } else {
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return
      next[key] = key === 'maxOutputTokens' ? Math.round(parsed) : parsed
    }
    setRuleDraft({ ...ruleDraft, samplingParameters: next })
  }

  const activeFamilyPreset = ruleDraft?.isFamily
    ? FAMILY_PRESETS.find((item) => item.id === ruleDraft.id) ?? null
    : null

  const title = uiText('运行时指令与模型适配')

  return createPortal(
    <ConfigurationTemplate
      values={{
        v: {
          edShow: true,
          edLabel: uiText('运行时指令'),
          edCrumb: title,
          edClose: onClose,
          edDocumentFill: true,
          edShowDoc: true,
          edHeadActs: [
            {
              label: uiText('导入 JSON'),
              click: importJson,
              fg: 'var(--text-secondary)',
              bg: 'transparent',
              bd: '1px solid var(--border-strong)',
            },
            {
              label: uiText('导出 JSON'),
              click: () => { void exportJson() },
              fg: 'var(--text-secondary)',
              bg: 'transparent',
              bd: '1px solid var(--border-strong)',
            },
          ],
        },
      }}
      slots={{
        EditorDocument: () => (
          <div className="hbs-runtime-dlg" data-runtime-instructions-dialog="true">
            <nav className="hbs-runtime-dlg-nav" aria-label={title}>
              <div className="hbs-runtime-dlg-nav-group">
                <div className="hbs-runtime-dlg-nav-head">
                  <span>{uiText('宿主运行指令')}</span>
                </div>
                {instructions.map((entry) => {
                  const isEnabled = entry.enabled !== false && (!entry.blockId || !disabledHostIds.has(entry.blockId))
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className="hbs-runtime-dlg-nav-item"
                      aria-pressed={selected.kind === 'host' && selectedHost?.id === entry.id}
                      onClick={() => {
                        setSelected({ kind: 'host', id: entry.id })
                        setStatusMessage(null)
                      }}
                    >
                      <span className="hbs-runtime-dlg-nav-item-name">{uiText(entry.title)}</span>
                      <span className={`hbs-runtime-dlg-nav-meta${!isEnabled ? ' is-off' : ''}`}>
                        {!isEnabled ? uiText('已停用') : `~${entry.estimatedTokens.toLocaleString()} tok`}
                      </span>
                    </button>
                  )
                })}
              </div>

              <div className="hbs-runtime-dlg-nav-group">
                <div className="hbs-runtime-dlg-nav-head">
                  <span>{uiText('全局模型自适应规则')}</span>
                  <button
                    type="button"
                    className="hbs-runtime-dlg-nav-add"
                    onClick={startNewRule}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>{uiText('新建规则')}</span>
                  </button>
                </div>
                {FAMILY_PRESETS.map((family) => {
                  const saved = settings?.rules.find((item) => item.id === family.id)
                  const active = selected.kind === 'rule' && selected.id === family.id
                  const badge = saved
                    ? saved.enabled === false
                      ? { text: uiText('已停用'), cls: 'is-off' }
                      : { text: uiText('已特调'), cls: 'is-on' }
                    : { text: uiText('默认开启'), cls: '' }
                  return (
                    <button
                      key={family.id}
                      type="button"
                      className="hbs-runtime-dlg-nav-item"
                      aria-pressed={active}
                      onClick={() => selectRule(family.id)}
                    >
                      <span className="hbs-runtime-dlg-nav-item-name">{uiText(family.title)}</span>
                      <span className={`hbs-runtime-dlg-nav-meta ${badge.cls}`}>{badge.text}</span>
                    </button>
                  )
                })}
                {customRules.map((rule) => {
                  const active = selected.kind === 'rule' && selected.id === rule.id
                  return (
                    <button
                      key={rule.id}
                      type="button"
                      className="hbs-runtime-dlg-nav-item"
                      aria-pressed={active}
                      onClick={() => selectRule(rule.id)}
                    >
                      <span className="hbs-runtime-dlg-nav-item-name">
                        {rule.modelMatchers[0] ?? rule.id}
                      </span>
                      <span className={`hbs-runtime-dlg-nav-meta ${rule.enabled === false ? 'is-off' : 'is-on'}`}>
                        {rule.enabled === false ? uiText('已停用') : uiText('已特调')}
                      </span>
                    </button>
                  )
                })}
                {ruleDraft?.isNew && selected.kind === 'rule' && selected.id === ruleDraft.id && (
                  <button
                    type="button"
                    className="hbs-runtime-dlg-nav-item"
                    aria-pressed="true"
                    onClick={() => undefined}
                  >
                    <span className="hbs-runtime-dlg-nav-item-name">
                      {ruleDraft.modelMatchers[0] || uiText('新建规则')}
                    </span>
                    <span className="hbs-runtime-dlg-nav-meta is-on">*</span>
                  </button>
                )}
              </div>
            </nav>

            <div className="hbs-runtime-dlg-main">
              {selected.kind === 'host' && selectedHost ? (
                <>
                  <div className="hbs-runtime-dlg-toolbar">
                    <div className="hbs-runtime-dlg-toolbar-left">
                      <span className="hbs-runtime-dlg-toolbar-title">{uiText(selectedHost.title)}</span>
                      <span className="hbs-runtime-dlg-toolbar-sub">
                        ~{selectedHost.estimatedTokens.toLocaleString()} tok
                      </span>
                    </div>
                    <div className="hbs-runtime-dlg-toolbar-right">
                      {selectedHost.toggleable && selectedHost.blockId && (() => {
                        const enabled = selectedHost.enabled !== false && !disabledHostIds.has(selectedHost.blockId)
                        return (
                          <span className="hbs-runtime-dlg-switch">
                            <span>{uiText('启用此宿主指令')}</span>
                            <button
                              type="button"
                              role="switch"
                              aria-label={uiText('启用此宿主指令')}
                              aria-checked={enabled}
                              disabled={saving}
                              className="hbs-runtime-dlg-switch-track"
                              onClick={() => { void toggleHostBlock(selectedHost.blockId!, enabled) }}
                            >
                              <span className="hbs-runtime-dlg-switch-thumb" />
                            </button>
                          </span>
                        )
                      })()}
                      <button
                        type="button"
                        className="hbs-runtime-dlg-icon-btn"
                        aria-label={uiText('自动换行')}
                        aria-pressed={wrap}
                        onClick={() => setWrap((value) => !value)}
                      >
                        <WrapText size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="hbs-runtime-dlg-icon-btn"
                        aria-label={uiText(copied ? '已复制' : '复制原文')}
                        onClick={() => { void copy(() => navigator.clipboard.writeText(selectedHost.content)) }}
                      >
                        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      </button>
                    </div>
                  </div>
                  <div className="hbs-runtime-dlg-body">
                    {statusMessage && (
                      <div role="status" className={`hbs-runtime-dlg-banner ${statusMessage.tone === 'error' ? 'is-error' : 'is-ok'}`}>
                        {statusMessage.text}
                      </div>
                    )}
                    {selectedHost.blockId && (selectedHost.enabled === false || disabledHostIds.has(selectedHost.blockId)) && (
                      <div className="hbs-runtime-dlg-banner">
                        {uiText('当前块已被停用，不会计入运行时 Token，也不会发往模型。')}
                      </div>
                    )}
                    <pre className="hbs-runtime-dlg-source" data-wrap={wrap}>
                      {selectedHost.content}
                    </pre>
                  </div>
                </>
              ) : ruleDraft ? (
                <>
                  <div className="hbs-runtime-dlg-toolbar">
                    <div className="hbs-runtime-dlg-toolbar-left">
                      <span className="hbs-runtime-dlg-toolbar-title">
                        {activeFamilyPreset ? uiText(activeFamilyPreset.title) : (ruleDraft.modelMatchers[0] || uiText('新建规则'))}
                      </span>
                      <span className="hbs-runtime-dlg-toolbar-sub">{ruleDraft.id}</span>
                    </div>
                    <div className="hbs-runtime-dlg-toolbar-right">
                      <span className="hbs-runtime-dlg-switch">
                        <span>{uiText('启用此规则')}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-label={uiText('启用此规则')}
                          aria-checked={ruleDraft.enabled}
                          className="hbs-runtime-dlg-switch-track"
                          onClick={() => setRuleDraft({ ...ruleDraft, enabled: !ruleDraft.enabled })}
                        >
                          <span className="hbs-runtime-dlg-switch-thumb" />
                        </button>
                      </span>
                    </div>
                  </div>
                  <div className="hbs-runtime-dlg-body">
                    {statusMessage && (
                      <div role="status" className={`hbs-runtime-dlg-banner ${statusMessage.tone === 'error' ? 'is-error' : 'is-ok'}`}>
                        {statusMessage.text}
                      </div>
                    )}

                    {activeFamilyPreset && (
                      <div className="hbs-runtime-dlg-card">
                        <div className="hbs-runtime-dlg-row">
                          <span className="hbs-runtime-dlg-label">{uiText('内置家族默认指引')}</span>
                          <button
                            type="button"
                            role="switch"
                            aria-label={uiText('内置家族默认指引')}
                            aria-checked={ruleDraft.builtinFamilyEnabled}
                            className="hbs-runtime-dlg-switch-track"
                            onClick={() =>
                              setRuleDraft({
                                ...ruleDraft,
                                builtinFamilyEnabled: !ruleDraft.builtinFamilyEnabled,
                              })
                            }
                          >
                            <span className="hbs-runtime-dlg-switch-thumb" />
                          </button>
                        </div>
                        <div className="hbs-runtime-dlg-hint">{activeFamilyPreset.builtinPreview}</div>
                      </div>
                    )}

                    <div className="hbs-runtime-dlg-card">
                      <span className="hbs-runtime-dlg-label">{uiText('模型与渠道匹配条件')}</span>
                      <div className="hbs-runtime-dlg-pills">
                        {ruleDraft.modelMatchers.map((matcher) => (
                          <span key={matcher} className="hbs-pm-cfg-tag">
                            <span>{matcher}</span>
                            <button
                              type="button"
                              className="hbs-pm-cfg-tag-rm"
                              aria-label={`${uiText('移除')} ${matcher}`}
                              onClick={() =>
                                setRuleDraft({
                                  ...ruleDraft,
                                  modelMatchers: ruleDraft.modelMatchers.filter((item) => item !== matcher),
                                })
                              }
                            >
                              <X size={11} aria-hidden="true" />
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="hbs-pm-cfg-input-row">
                        <input
                          type="text"
                          className="hbs-pm-cfg-input"
                          value={matcherInput}
                          aria-label={uiText('模型与渠道匹配条件')}
                          placeholder={uiText('输入模型或渠道通配符，如 gpt-5*、apiProvider:openai')}
                          onChange={(event) => setMatcherInput(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && !event.nativeEvent.isComposing && matcherInput.trim()) {
                              event.preventDefault()
                              const trimmed = matcherInput.trim()
                              if (!ruleDraft.modelMatchers.includes(trimmed)) {
                                setRuleDraft({
                                  ...ruleDraft,
                                  modelMatchers: [...ruleDraft.modelMatchers, trimmed],
                                })
                              }
                              setMatcherInput('')
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="hbs-pm-cfg-add-btn"
                          disabled={!matcherInput.trim()}
                          onClick={() => {
                            const trimmed = matcherInput.trim()
                            if (trimmed && !ruleDraft.modelMatchers.includes(trimmed)) {
                              setRuleDraft({
                                ...ruleDraft,
                                modelMatchers: [...ruleDraft.modelMatchers, trimmed],
                              })
                            }
                            setMatcherInput('')
                          }}
                        >
                          {uiText('添加')}
                        </button>
                      </div>
                    </div>

                    <div className="hbs-runtime-dlg-card">
                      <span className="hbs-runtime-dlg-label">{uiText('表达与执行风格')}</span>
                      <div className="hbs-runtime-dlg-pills">
                        {TRAIT_OPTIONS.map((trait) => {
                          const pressed = ruleDraft.traits[trait.id] === true
                          return (
                            <button
                              key={trait.id}
                              type="button"
                              className="hbs-runtime-dlg-pill"
                              aria-pressed={pressed}
                              onClick={() => {
                                const nextTraits = { ...ruleDraft.traits }
                                if (pressed) delete nextTraits[trait.id]
                                else nextTraits[trait.id] = true
                                setRuleDraft({ ...ruleDraft, traits: nextTraits })
                              }}
                            >
                              {uiText(trait.label)}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="hbs-runtime-dlg-card">
                      <span className="hbs-runtime-dlg-label">{uiText('停用宿主内置块')}</span>
                      <div className="hbs-runtime-dlg-pills">
                        {HOST_BLOCK_OPTIONS.map((option) => {
                          const pressed = ruleDraft.disabledPromptBlockIds.includes(option.id)
                          return (
                            <button
                              key={option.id}
                              type="button"
                              className="hbs-runtime-dlg-pill"
                              aria-pressed={pressed}
                              onClick={() =>
                                setRuleDraft({
                                  ...ruleDraft,
                                  disabledPromptBlockIds: pressed
                                    ? ruleDraft.disabledPromptBlockIds.filter((item) => item !== option.id)
                                    : [...ruleDraft.disabledPromptBlockIds, option.id],
                                })
                              }
                            >
                              {uiText(option.label)}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="hbs-runtime-dlg-card">
                      <span className="hbs-runtime-dlg-label">{uiText('补充指令正文')}</span>
                      <textarea
                        className="hbs-runtime-dlg-textarea"
                        aria-label={uiText('补充指令正文')}
                        placeholder={uiText('针对匹配模型的补充表达或行为指引…')}
                        value={ruleDraft.customInstructions}
                        onChange={(event) => setRuleDraft({ ...ruleDraft, customInstructions: event.target.value })}
                      />
                    </div>

                    <div className="hbs-runtime-dlg-card">
                      <span className="hbs-runtime-dlg-label">{uiText('采样参数覆盖（留空继承）')}</span>
                      <div className="hbs-pm-cfg-sampling-grid">
                        <div className="hbs-pm-cfg-sampling-item">
                          <label htmlFor="rt-samp-temp">Temperature</label>
                          <input
                            id="rt-samp-temp"
                            type="number"
                            step="0.1"
                            min="0"
                            max="2"
                            placeholder="—"
                            className="hbs-pm-cfg-input"
                            value={ruleDraft.samplingParameters.temperature ?? ''}
                            onChange={(event) => updateDraftSampling('temperature', event.target.value)}
                          />
                        </div>
                        <div className="hbs-pm-cfg-sampling-item">
                          <label htmlFor="rt-samp-topp">Top P</label>
                          <input
                            id="rt-samp-topp"
                            type="number"
                            step="0.05"
                            min="0"
                            max="1"
                            placeholder="—"
                            className="hbs-pm-cfg-input"
                            value={ruleDraft.samplingParameters.topP ?? ''}
                            onChange={(event) => updateDraftSampling('topP', event.target.value)}
                          />
                        </div>
                        <div className="hbs-pm-cfg-sampling-item">
                          <label htmlFor="rt-samp-maxout">{uiText('最大输出 Token')}</label>
                          <input
                            id="rt-samp-maxout"
                            type="number"
                            step="256"
                            min="1"
                            placeholder="—"
                            className="hbs-pm-cfg-input"
                            value={ruleDraft.samplingParameters.maxOutputTokens ?? ''}
                            onChange={(event) => updateDraftSampling('maxOutputTokens', event.target.value)}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="hbs-runtime-dlg-actions">
                      {!ruleDraft.isNew && (
                        <button
                          type="button"
                          className="hbs-runtime-dlg-btn is-danger"
                          disabled={saving}
                          onClick={() => { void removeRule() }}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          <span>{ruleDraft.isFamily ? uiText('恢复默认') : uiText('删除规则')}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="hbs-runtime-dlg-btn is-primary"
                        disabled={saving}
                        onClick={() => { void saveRule() }}
                      >
                        {uiText('保存规则')}
                      </button>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </div>
        ),
      }}
    />,
    document.body,
  )
}
