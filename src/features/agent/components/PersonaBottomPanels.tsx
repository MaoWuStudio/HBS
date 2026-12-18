// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useState, type CSSProperties } from 'react'
import { Check, Copy, Maximize2, RotateCcw } from 'lucide-react'
import {
  normalizePersonaSamplingParameters,
  type AgentProfile,
  type PersonaSamplingParameters,
} from '@shared/agents/agentProfiles'
import type {
  AssetInventoryEntry,
  PromptModuleAsset,
  PromptPackAsset,
} from '@shared/assets/assetContracts'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { TextTransformPreview } from '@/lib/personaPresetPackage'

type SamplingKey = keyof PersonaSamplingParameters

interface SamplingFieldSpec {
  readonly key: SamplingKey
  readonly label: string
  readonly shortLabel: string
  readonly desc: string
  readonly min: number
  readonly max: number
  readonly step: number
  readonly sliderFallback: number
  readonly integer?: boolean
}

const SAMPLING_FIELD_SPECS: readonly SamplingFieldSpec[] = [
  {
    key: 'temperature',
    label: 'Temperature',
    shortLabel: 'Temp',
    desc: '控制采样随机性与创造力；推理锁定模式会自动跳过。',
    min: 0,
    max: 2,
    step: 0.05,
    sliderFallback: 1,
  },
  {
    key: 'topP',
    label: 'Top P',
    shortLabel: 'Top P',
    desc: '核采样累计概率阈值；部分模型与 Temperature 同时开启时优先保留 Temperature。',
    min: 0,
    max: 1,
    step: 0.01,
    sliderFallback: 0.95,
  },
  {
    key: 'topK',
    label: 'Top K',
    shortLabel: 'Top K',
    desc: '每步保留的最高概率候选词数（Gemini / Claude / 本地兼容接口支持）。',
    min: 1,
    max: 500,
    step: 1,
    sliderFallback: 40,
    integer: true,
  },
  {
    key: 'frequencyPenalty',
    label: 'Frequency Penalty',
    shortLabel: 'Freq',
    desc: '按已出现频次降低重复用词概率（OpenAI 兼容与非思考 Gemini 支持）。',
    min: -2,
    max: 2,
    step: 0.05,
    sliderFallback: 0,
  },
  {
    key: 'presencePenalty',
    label: 'Presence Penalty',
    shortLabel: 'Pres',
    desc: '鼓励引入尚未出现的新话题与词汇（OpenAI 兼容与非思考 Gemini 支持）。',
    min: -2,
    max: 2,
    step: 0.05,
    sliderFallback: 0,
  },
  {
    key: 'maxOutputTokens',
    label: '最大输出 Token',
    shortLabel: 'MaxTok',
    desc: '单次回复输出上限；留空则继承渠道或模型默认上限。',
    min: 256,
    max: 65536,
    step: 256,
    sliderFallback: 4096,
    integer: true,
  },
]

export function summarizePersonaSampling(
  params: PersonaSamplingParameters | undefined,
): { count: number; detail: string } {
  if (!params) return { count: 0, detail: '' }
  const parts: string[] = []
  for (const spec of SAMPLING_FIELD_SPECS) {
    const val = params[spec.key]
    if (typeof val === 'number' && Number.isFinite(val)) {
      parts.push(`${spec.shortLabel} ${val}`)
    }
  }
  if (parts.length === 0) return { count: 0, detail: '' }
  const shown = parts.slice(0, 3).join(' · ')
  return {
    count: parts.length,
    detail: parts.length > 3 ? `${shown} +${parts.length - 3}` : shown,
  }
}

export function PersonaSamplingPanel({
  profileId,
  samplingParameters,
  onChange,
}: {
  profileId: string
  samplingParameters?: PersonaSamplingParameters
  onChange: (next: PersonaSamplingParameters | undefined) => void
}) {
  const uiText = usePrototypeText()
  const baseId = useId()
  const [drafts, setDrafts] = useState<Partial<Record<SamplingKey, string>>>({})

  useEffect(() => {
    setDrafts({})
  }, [profileId])

  const current = samplingParameters ?? {}
  const { count } = summarizePersonaSampling(samplingParameters)

  const commitKey = (key: SamplingKey, value: number | undefined) => {
    const nextRaw: Record<string, unknown> = { ...current }
    if (value === undefined || !Number.isFinite(value)) {
      delete nextRaw[key]
    } else {
      nextRaw[key] = value
    }
    onChange(normalizePersonaSamplingParameters(nextRaw))
  }

  return (
    <div
      data-persona-sampling-panel="1"
      style={{
        marginTop: '6px',
        padding: '10px 14px 12px',
        borderRadius: '10px',
        background: 'var(--surface-1)',
        border: '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          paddingBottom: '6px',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        <span
          style={{
            fontSize: '11.5px',
            lineHeight: 1.5,
            color: 'var(--text-tertiary)',
            textWrap: 'pretty',
          } as CSSProperties}
        >
          {uiText('未覆盖的参数不会写入请求体；遇到不支持采样或惩罚项的推理模型时会自动跳过。')}
        </span>
        {count > 0 && (
          <button
            type="button"
            onClick={() => {
              setDrafts({})
              onChange(undefined)
            }}
            className="hbs-theme-reset-btn"
            style={{
              flex: 'none',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              height: '24px',
              padding: '0 8px',
              borderRadius: '6px',
              fontSize: '11.5px',
              color: 'var(--accent)',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>{uiText('全部恢复继承')}</span>
          </button>
        )}
      </div>

      {SAMPLING_FIELD_SPECS.map((spec, idx) => {
        const committed = current[spec.key]
        const isOverridden = typeof committed === 'number' && Number.isFinite(committed)
        const sliderValue = isOverridden
          ? Math.min(spec.max, Math.max(spec.min, committed))
          : spec.sliderFallback
        const pct = `${Math.max(0, Math.min(100, ((sliderValue - spec.min) / (spec.max - spec.min)) * 100)).toFixed(1)}%`
        const sliderId = `${baseId}-slider-${spec.key}`
        const draftValue = drafts[spec.key]
        const inputText = draftValue !== undefined ? draftValue : isOverridden ? String(committed) : ''
        const isLast = idx === SAMPLING_FIELD_SPECS.length - 1

        const commitDraftText = (rawText: string) => {
          const trimmed = rawText.trim()
          setDrafts((prev) => {
            const next = { ...prev }
            delete next[spec.key]
            return next
          })
          if (!trimmed) {
            if (isOverridden) commitKey(spec.key, undefined)
            return
          }
          const parsed = Number(trimmed)
          if (!Number.isFinite(parsed)) return
          if (spec.key === 'maxOutputTokens') {
            commitKey(spec.key, Math.max(1, Math.round(parsed)))
            return
          }
          const clamped = Math.min(spec.max, Math.max(spec.min, spec.integer ? Math.round(parsed) : parsed))
          commitKey(spec.key, clamped)
        }

        return (
          <div
            key={spec.key}
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '12px',
              minHeight: '46px',
              padding: '6px 0',
              borderBottom: isLast ? 'none' : '1px solid var(--border-subtle)',
            }}
          >
            <div style={{ flex: '1 1 200px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
              <label
                htmlFor={sliderId}
                style={{
                  fontSize: '12px',
                  fontWeight: 500,
                  color: isOverridden ? 'var(--text-primary)' : 'var(--text-secondary)',
                  cursor: 'pointer',
                }}
              >
                {uiText(spec.label)}
              </label>
              <span style={{ fontSize: '11px', color: 'var(--text-faint)', lineHeight: 1.45 }}>
                {uiText(spec.desc)}
              </span>
            </div>

            <div style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: '10px' }}>
              <input
                id={sliderId}
                type="range"
                className="hbs-contrast-slider"
                min={spec.min}
                max={spec.max}
                step={spec.step}
                value={sliderValue}
                onChange={(event) => {
                  const nextNum = Number(event.currentTarget.value)
                  setDrafts((prev) => {
                    if (!(spec.key in prev)) return prev
                    const next = { ...prev }
                    delete next[spec.key]
                    return next
                  })
                  commitKey(spec.key, spec.integer ? Math.round(nextNum) : nextNum)
                }}
                style={{
                  inlineSize: '132px',
                  opacity: isOverridden ? 1 : 0.55,
                  '--slider-progress': pct,
                  '--slider-fill-color': isOverridden ? 'var(--accent)' : 'var(--border-strong)',
                } as CSSProperties}
              />

              <input
                type="number"
                aria-label={`${uiText(spec.label)} ${uiText('数值')}`}
                min={spec.key === 'maxOutputTokens' ? 1 : spec.min}
                max={spec.key === 'maxOutputTokens' ? undefined : spec.max}
                step={spec.step}
                placeholder={uiText('继承')}
                value={inputText}
                onChange={(event) => {
                  const val = event.currentTarget.value
                  setDrafts((prev) => ({ ...prev, [spec.key]: val }))
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    setDrafts((prev) => {
                      const next = { ...prev }
                      delete next[spec.key]
                      return next
                    })
                    event.currentTarget.blur()
                  }
                }}
                onBlur={(event) => commitDraftText(event.currentTarget.value)}
                style={{
                  width: '82px',
                  height: '28px',
                  padding: '0 8px',
                  borderRadius: '7px',
                  background: 'var(--surface-2)',
                  border: `1px solid ${isOverridden ? 'var(--border-strong)' : 'var(--border-subtle)'}`,
                  fontSize: '12px',
                  fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                  fontVariantNumeric: 'tabular-nums',
                  color: 'var(--text-primary)',
                  textAlign: 'right',
                  outline: 'none',
                }}
              />

              <div style={{ width: '56px', display: 'flex', justifyContent: 'flex-end' }}>
                {isOverridden ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDrafts((prev) => {
                        const next = { ...prev }
                        delete next[spec.key]
                        return next
                      })
                      commitKey(spec.key, undefined)
                    }}
                    className="hbs-configuration-108"
                    style={{
                      fontSize: '11.5px',
                      color: 'var(--accent)',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {uiText('恢复继承')}
                  </button>
                ) : (
                  <span style={{ fontSize: '11px', color: 'var(--text-faint)', whiteSpace: 'nowrap' }}>
                    {uiText('继承中')}
                  </span>
                )}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export interface CompiledSegmentView {
  readonly id: string
  readonly name: string
  readonly sourceLabel: string
  readonly content: string
  readonly tokens: number
}

export function PersonaRuntimeInspectorPanel({
  profile,
  segments,
  unresolvedCount,
  linkedPack,
  copied,
  onCopyFullPrompt,
  onOpenAssemblyModal,
}: {
  profile: AgentProfile
  segments: readonly CompiledSegmentView[]
  unresolvedCount: number
  linkedPack: PromptPackAsset | null
  copied: boolean
  onCopyFullPrompt: () => void
  onOpenAssemblyModal: () => void
}) {
  const uiText = usePrototypeText()
  const [expandedSegmentId, setExpandedSegmentId] = useState<string | null>(null)

  useEffect(() => {
    setExpandedSegmentId(null)
  }, [profile.id])

  const totalTokens = segments.reduce((sum, seg) => sum + seg.tokens, 0)
  const maxSegmentTokens = Math.max(1, ...segments.map((seg) => seg.tokens))

  const textTransforms: readonly TextTransformPreview[] = Array.isArray(linkedPack?.metadata?.textTransforms)
    ? (linkedPack.metadata.textTransforms as TextTransformPreview[])
    : []
  const externalSettings = linkedPack?.metadata?.externalSettings && typeof linkedPack.metadata.externalSettings === 'object'
    ? (linkedPack.metadata.externalSettings as Record<string, unknown>)
    : null
  const externalKeysCount = externalSettings ? Object.keys(externalSettings).length : 0
  const originalFileName = typeof linkedPack?.metadata?.originalFileName === 'string'
    ? linkedPack.metadata.originalFileName
    : null

  return (
    <div
      data-persona-runtime-inspector="1"
      style={{
        marginTop: '6px',
        padding: '10px 14px 12px',
        borderRadius: '10px',
        background: 'var(--surface-1)',
        border: '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '10px',
          paddingBottom: '8px',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--text-primary)' }}>
            {uiText('分段装配检视')}
          </span>
          <span
            style={{
              fontSize: '11.5px',
              color: 'var(--text-tertiary)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {uiText('生效 {{count}} 段 · 合计 ~{{tokens}} tok', {
              count: segments.length,
              tokens: totalTokens.toLocaleString(),
            })}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <button
            type="button"
            onClick={onCopyFullPrompt}
            className="hbs-configuration-106"
            style={{
              height: '26px',
              padding: '0 10px',
              borderRadius: '7px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer',
              fontSize: '11.5px',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-subtle)',
              whiteSpace: 'nowrap',
            }}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{uiText(copied ? '已复制全文' : '复制全文')}</span>
          </button>
          <button
            type="button"
            onClick={onOpenAssemblyModal}
            className="hbs-configuration-106"
            style={{
              height: '26px',
              padding: '0 10px',
              borderRadius: '7px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer',
              fontSize: '11.5px',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-subtle)',
              whiteSpace: 'nowrap',
            }}
          >
            <Maximize2 size={12} aria-hidden="true" />
            <span>{uiText('完整装配预览')}</span>
          </button>
        </div>
      </div>

      {segments.length === 0 ? (
        <div style={{ fontSize: '11.5px', color: 'var(--text-faint)', padding: '4px 0' }}>
          {uiText('当前没有启用的提示词分段。')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {segments.map((seg, idx) => {
            const isOpen = expandedSegmentId === seg.id
            const barPct = `${Math.max(4, Math.round((seg.tokens / maxSegmentTokens) * 100))}%`
            return (
              <div key={seg.id} style={{ borderBottom: idx === segments.length - 1 ? 'none' : '1px solid var(--border-subtle)' }}>
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setExpandedSegmentId(isOpen ? null : seg.id)}
                  className="hbs-configuration-40"
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    minHeight: '34px',
                    padding: '4px 6px',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    textAlign: 'left',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    width="11"
                    height="11"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="var(--text-faint)"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="hbs-theme-adv-chev"
                    style={{
                      flex: 'none',
                      transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)',
                    }}
                  >
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                  <span
                    style={{
                      flex: 'none',
                      width: '22px',
                      fontSize: '11px',
                      color: 'var(--text-faint)',
                      fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    #{idx + 1}
                  </span>
                  <span
                    style={{
                      flex: '1',
                      minWidth: 0,
                      fontSize: '12px',
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {seg.name}
                  </span>
                  <span
                    style={{
                      flex: 'none',
                      height: '18px',
                      padding: '0 6px',
                      borderRadius: '5px',
                      fontSize: '10.5px',
                      lineHeight: '18px',
                      background: 'var(--code-bg)',
                      color: 'var(--text-tertiary)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {seg.sourceLabel}
                  </span>
                  <div
                    aria-hidden="true"
                    style={{
                      flex: 'none',
                      width: '56px',
                      height: '4px',
                      borderRadius: '999px',
                      background: 'var(--surface-2)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: barPct,
                        height: '100%',
                        borderRadius: '999px',
                        background: 'color-mix(in srgb, var(--accent) 60%, var(--surface-2))',
                      }}
                    />
                  </div>
                  <span
                    style={{
                      flex: 'none',
                      width: '58px',
                      textAlign: 'right',
                      fontSize: '11px',
                      color: 'var(--text-secondary)',
                      fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    ~{seg.tokens}
                  </span>
                </button>
                {isOpen && (
                  <div
                    style={{
                      margin: '4px 6px 10px 26px',
                      padding: '9px 11px',
                      borderRadius: '8px',
                      background: 'var(--code-bg)',
                      fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                      fontSize: '11.5px',
                      lineHeight: 1.65,
                      color: 'var(--text-secondary)',
                      whiteSpace: 'pre-wrap',
                      overflowWrap: 'anywhere',
                      maxHeight: '220px',
                      overflowY: 'auto',
                    }}
                  >
                    {seg.content}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {unresolvedCount > 0 && (
        <div style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>
          {uiText('提示：有 {{count}} 个外部文件或停用模块未在内存摘要中展开，点击「完整装配预览」可加载全量文件正文。', {
            count: unresolvedCount,
          })}
        </div>
      )}

      {linkedPack && (
        <div
          style={{
            marginTop: '2px',
            padding: '9px 11px',
            borderRadius: '8px',
            background: 'var(--surface-2)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 500, color: 'var(--text-primary)' }}>
                {uiText('来源导入包：{{name}}', { name: linkedPack.name })}
              </span>
              <span
                style={{
                  height: '17px',
                  padding: '0 6px',
                  borderRadius: '4px',
                  fontSize: '10.5px',
                  lineHeight: '17px',
                  background: 'var(--surface-1)',
                  color: 'var(--text-tertiary)',
                }}
              >
                {linkedPack.sourceFormat === 'sillytavern' ? 'SillyTavern' : 'HongBaoShu'}
              </span>
            </div>
            {originalFileName && (
              <span
                style={{
                  fontSize: '11px',
                  color: 'var(--text-faint)',
                  fontFamily: "'JetBrains Mono','Cascadia Code',Consolas,monospace",
                }}
              >
                {originalFileName}
              </span>
            )}
          </div>

          <div style={{ fontSize: '11px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            {uiText('包内启用模块 {{enabled}} 项 · 已纳管 {{adopted}} 项 · 本地派生/修改 {{modified}} 项', {
              enabled: linkedPack.adoptionSummary?.enabledCount ?? 0,
              adopted: linkedPack.adoptionSummary?.adoptedCount ?? 0,
              modified: linkedPack.adoptionSummary?.modifiedCount ?? 0,
            })}
            {externalKeysCount > 0
              ? ` · ${uiText('保留 {{count}} 项原始模型元数据', { count: externalKeysCount })}`
              : ''}
          </div>

          {textTransforms.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', paddingTop: '2px' }}>
              <span style={{ fontSize: '11px', color: 'var(--text-tertiary)' }}>
                {uiText('正则转换预检（共 {{count}} 条，仅展示来源规则，不自动改写运行时输入输出）：', {
                  count: textTransforms.length,
                })}
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '5px' }}>
                {textTransforms.slice(0, 8).map((rule) => (
                  <span
                    key={rule.id}
                    title={rule.pattern ? `${rule.pattern} -> ${rule.replacement ?? ''}` : rule.name}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '2px 7px',
                      borderRadius: '5px',
                      background: 'var(--surface-1)',
                      border: '1px solid var(--border-subtle)',
                      fontSize: '10.5px',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <span>{rule.name}</span>
                    <span style={{ color: rule.riskLevel === 'high' ? 'var(--danger)' : 'var(--text-faint)' }}>
                      · {rule.phase}
                    </span>
                  </span>
                ))}
                {textTransforms.length > 8 && (
                  <span style={{ fontSize: '10.5px', color: 'var(--text-faint)', alignSelf: 'center' }}>
                    +{textTransforms.length - 8}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function buildCompiledSegmentViews(input: {
  profile: AgentProfile
  modules: readonly AssetInventoryEntry<PromptModuleAsset>[]
  isUserModule: (entry: AssetInventoryEntry<PromptModuleAsset>) => boolean
  uiText: ReturnType<typeof usePrototypeText>
}): CompiledSegmentView[] {
  const sourceLabels = {
    official: input.uiText('内置'),
    local: input.uiText('用户'),
    community: input.uiText('社区'),
    imported: input.uiText('导入'),
  } as const
  const segments: CompiledSegmentView[] = []
  const legacyPrompt = typeof input.profile.systemPrompt === 'string' ? input.profile.systemPrompt.trim() : ''
  if (legacyPrompt) {
    const formatted = `### ${input.profile.name}\n${legacyPrompt}`
    segments.push({
      id: '__legacy_system_prompt__',
      name: input.profile.name,
      sourceLabel: input.uiText('内联提示词'),
      content: formatted,
      tokens: estimateTextTokens(formatted),
    })
  }
  for (const entry of input.modules) {
    const rawBody = typeof entry.asset.inlineContent === 'string' ? entry.asset.inlineContent.trim() : ''
    if (!rawBody) continue
    const formatted = `### ${entry.asset.name}\n${rawBody}`
    segments.push({
      id: entry.asset.id,
      name: entry.asset.name,
      sourceLabel: input.isUserModule(entry)
        ? input.uiText('设置 · 对话偏好')
        : sourceLabels[entry.asset.source] ?? entry.asset.source,
      content: formatted,
      tokens: estimateTextTokens(formatted),
    })
  }
  return segments
}
