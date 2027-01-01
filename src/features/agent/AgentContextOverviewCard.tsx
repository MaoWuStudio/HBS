// SPDX-License-Identifier: MPL-2.0
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { AgentContextPreview } from '@shared/agents/agentContextPreview'
import { AnchoredPopup } from '@/components/ui/AnchoredPopup'
import { OnboardingCoachmark } from '@/features/workbench/OnboardingCoachmark'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import type { AgentContextPreviewDialogKind } from './AgentContextPreviewDialog'
import { MODEL_TUNING_COLOR, modelTuningSummary } from './modelTuningPresentation'

const STORAGE_KEY = 'hbs.agentContextPreview.referenceCapacity'
const MODEL_TIP_KEY = 'hbs.agentContextPreview.modelTuningTip.v1'
const DEFAULT_UNKNOWN_REFERENCE_TOKENS = 512_000
const MONO = "'JetBrains Mono','Cascadia Code',Consolas,monospace"

export const REFERENCE_CAPACITY_PRESETS = [
  { label: '200K', tokens: 200_000 },
  { label: '272K', tokens: 272_000 },
  { label: '512K', tokens: 512_000 },
  { label: '1M', tokens: 1_000_000 },
] as const

export type ReferenceCapacityChoice =
  | { readonly mode: 'auto' }
  | { readonly mode: 'preset'; readonly label: string; readonly tokens: number }
  | { readonly mode: 'model'; readonly modelKey: string; readonly label: string; readonly tokens: number }

export interface RegisteredCapacityModelOption {
  readonly id: string
  readonly label: string
  readonly tokens: number
}

export interface AttributedPluginSummary {
  readonly id: string
  readonly name: string
  readonly uiOnly: boolean
  readonly estimatedTokens: number
}

export interface AgentContextSceneOption {
  readonly id: string
  readonly label: string
  readonly extensionId?: string
  readonly slotId?: string
  readonly sessionProfileId?: string
}

function readStoredReferenceChoice(): ReferenceCapacityChoice {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { mode: 'auto' }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { mode: 'auto' }
    const record = parsed as Record<string, unknown>
    if (record.mode === 'preset' && typeof record.label === 'string' && typeof record.tokens === 'number' && record.tokens > 0) {
      return { mode: 'preset', label: record.label, tokens: record.tokens }
    }
    if (
      record.mode === 'model'
      && typeof record.modelKey === 'string'
      && typeof record.label === 'string'
      && typeof record.tokens === 'number'
      && record.tokens > 0
    ) {
      return { mode: 'model', modelKey: record.modelKey, label: record.label, tokens: record.tokens }
    }
  } catch { /* Storage unavailability falls back to automatic model capacity. */ }
  return { mode: 'auto' }
}

function writeStoredReferenceChoice(choice: ReferenceCapacityChoice): void {
  try {
    if (choice.mode === 'auto') window.localStorage.removeItem(STORAGE_KEY)
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(choice))
  } catch { /* UI-only reference coordinate preference never blocks rendering. */ }
}

export function formatCompactCapacity(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`
  return tokens.toLocaleString()
}

function useModelTuningTip(eligible: boolean) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const button = anchor.current
    if (!eligible || !button) return
    try {
      if (window.localStorage.getItem(MODEL_TIP_KEY)) return
    } catch { return }
    const show = () => {
      setOpen(true)
      try { window.localStorage.setItem(MODEL_TIP_KEY, '1') } catch { /* Optional preference. */ }
    }
    if (typeof IntersectionObserver === 'undefined') {
      show()
      return
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      observer.disconnect()
      show()
    })
    observer.observe(button)
    return () => observer.disconnect()
  }, [eligible])

  useEffect(() => {
    if (!open) return
    const dismiss = () => setOpen(false)
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') dismiss() }
    if (!eligible) dismiss()
    document.addEventListener('click', dismiss, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('click', dismiss, true)
      document.removeEventListener('keydown', escape)
    }
  }, [open, eligible])
  return { anchor, open: eligible && open, dismiss: () => setOpen(false) }
}

export function AgentContextOverviewCard({
  preview,
  loading,
  error,
  onRetry,
  profileName,
  activeModelCapacity,
  registeredModels,
  attributedPlugins,
  sceneOptions,
  selectedSceneId,
  previewDialogOpen,
  onSelectScene,
  onOpenPreview,
  onOpenWorkspaceEntry,
  onEditPersona,
}: {
  preview: AgentContextPreview | null
  loading: boolean
  error?: string
  onRetry?: () => void
  profileName: string
  activeModelCapacity: number | null
  registeredModels: readonly RegisteredCapacityModelOption[]
  attributedPlugins: readonly AttributedPluginSummary[]
  sceneOptions?: readonly AgentContextSceneOption[]
  selectedSceneId?: string
  previewDialogOpen?: boolean
  onSelectScene?: (sceneId: string) => void
  onOpenPreview: (kind: AgentContextPreviewDialogKind) => void
  onOpenWorkspaceEntry?: (entryId: string) => void
  onEditPersona: () => void
}) {
  const uiText = usePrototypeText()
  const [choice, setChoice] = useState<ReferenceCapacityChoice>(readStoredReferenceChoice)
  const [menuOpen, setMenuOpen] = useState(false)
  const [sceneMenuOpen, setSceneMenuOpen] = useState(false)
  const mainScene = selectedSceneId === 'default'
  const modelTip = useModelTuningTip(mainScene && !!preview && !previewDialogOpen && !menuOpen && !sceneMenuOpen)
  const modelTipText = uiText('HBS 按主会话的模型匹配提示词。没有匹配时显示 0 tok。点这里查看原文或调整开关。')

  useEffect(() => {
    setChoice(readStoredReferenceChoice())
  }, [])

  const selectChoice = (next: ReferenceCapacityChoice) => {
    setChoice(next)
    writeStoredReferenceChoice(next)
    setMenuOpen(false)
  }

  const matchedModel = choice.mode === 'model'
    ? registeredModels.find(item => item.id === choice.modelKey)
    : undefined

  const resolvedCapacity = (() => {
    if (choice.mode === 'preset') {
      return { tokens: choice.tokens, label: uiText('参考 {{label}}', { label: choice.label }), explicitReference: true }
    }
    if (choice.mode === 'model') {
      const tokens = matchedModel?.tokens ?? choice.tokens
      const name = matchedModel?.label ?? choice.label
      return {
        tokens,
        label: uiText('参考 {{label}}', { label: `${name} (${formatCompactCapacity(tokens)})` }),
        explicitReference: true,
      }
    }
    if (activeModelCapacity !== null && activeModelCapacity > 0) {
      return { tokens: activeModelCapacity, label: activeModelCapacity.toLocaleString(), explicitReference: false }
    }
    return {
      tokens: DEFAULT_UNKNOWN_REFERENCE_TOKENS,
      label: uiText('参考 {{label}}', { label: '512K' }),
      explicitReference: false,
    }
  })()

  const complete = preview?.stats.complete === true
  const showPctText = Boolean(preview && resolvedCapacity.tokens > 0 && (complete || resolvedCapacity.explicitReference))
  const ratio = preview && resolvedCapacity.tokens > 0
    ? (preview.stats.totalTokens / resolvedCapacity.tokens) * 100
    : null
  const pctText = showPctText && ratio !== null ? `${Math.round(ratio * 10) / 10}%` : ''

  const tokenText = (value: number | undefined) => (value === undefined ? '—' : `~${value.toLocaleString()} tok`)
  const prefixText = preview
    ? `${complete ? '' : `${uiText('已估算部分')} · `}${tokenText(preview.stats.totalTokens)} / `
    : loading
      ? uiText('加载中…')
      : '—'

  const segments = preview
    ? [
        { key: 'runtime', label: uiText('运行时指令'), tokens: preview.stats.runtimeTokens, color: 'var(--accent)' },
        { key: 'model-tuning', label: uiText('模型强化提示词'), tokens: preview.stats.modelTuningTokens, color: MODEL_TUNING_COLOR },
        { key: 'persona', label: uiText('人格预设「{{name}}」', { name: profileName }), tokens: preview.stats.personaTokens, color: 'var(--success)' },
        { key: 'skills', label: uiText('技能目录'), tokens: preview.stats.skillTokens, color: 'var(--warning)' },
        { key: 'tools', label: uiText('工具定义'), tokens: preview.stats.toolTokens, color: 'var(--text-secondary)' },
        ...(preview.workspace
          ? [{
              key: 'workspace',
              label: uiText('工作区上下文 · {{name}}', { name: preview.workspace.folderName }),
              tokens: preview.workspace.totalTokens,
              color: 'color-mix(in srgb, var(--accent) 55%, var(--success))',
            }]
          : []),
      ]
    : []

  const disabledHostCount = preview
    ? preview.instructions.filter((item) => item.enabled === false).length
    : 0
  const skills = preview?.skills
  const skillTag = skills && [
    skills.mode === 'deferred' ? uiText('仅查找提示')
      : skills.mode === 'instructions' ? uiText('开场正文 {{count}}', { count: skills.skillCount })
      : uiText('开场简介 {{count}}', { count: skills.skillCount }),
    skills.lookupCount ? uiText('按需 {{count}}', { count: skills.lookupCount }) : '',
    skills.manualCount ? uiText('手动 {{count}}', { count: skills.manualCount }) : '',
  ].filter(Boolean).join(' · ')
  const mainRows = [
    {
      dot: 'var(--accent)',
      name: uiText('运行时指令'),
      tag: disabledHostCount > 0 ? uiText('已停用 {{count}} 项', { count: disabledHostCount }) : '',
      tok: tokenText(preview?.stats.runtimeTokens),
      link: uiText('管理与查看 ›'),
      ariaLabel: uiText('查看运行时指令原文'),
      disabled: !preview?.instructions.length,
      click: () => onOpenPreview('runtime'),
    },
    {
      dot: MODEL_TUNING_COLOR,
      name: uiText('模型强化提示词'),
      tag: preview ? modelTuningSummary(preview, uiText) : '',
      tok: preview?.stats.modelTuningTokens === 0 ? '0 tok' : tokenText(preview?.stats.modelTuningTokens),
      link: uiText('管理与查看 ›'),
      ariaLabel: uiText('管理模型强化提示词'),
      anchor: modelTip.anchor,
      tooltip: mainScene && !modelTip.open ? modelTipText : undefined,
      disabled: !preview,
      click: () => onOpenPreview('model-tuning'),
    },
    {
      dot: 'var(--success)',
      name: uiText('人格预设「{{name}}」', { name: profileName }),
      tag: preview ? uiText('{{count}} 个模块', { count: preview.persona.moduleCount }) : '',
      tok: tokenText(preview?.stats.personaTokens),
      link: uiText('编辑 ›'),
      ariaLabel: undefined,
      disabled: false,
      click: onEditPersona,
    },
    {
      dot: 'var(--warning)',
      name: uiText('技能目录'),
      tag: skillTag ?? '',
      tok: preview?.stats.skillTokens === 0 ? '0 tok' : tokenText(preview?.stats.skillTokens),
      link: uiText('查看原文 ›'),
      ariaLabel: uiText('查看技能目录原文'),
      disabled: !preview,
      click: () => onOpenPreview('skills'),
    },
    {
      dot: 'var(--text-secondary)',
      name: uiText('工具定义'),
      tag: preview ? uiText('{{count}} 个工具', { count: preview.tools.length }) : '',
      tok: tokenText(preview?.stats.toolTokens),
      link: uiText('查看原文 ›'),
      ariaLabel: uiText('查看工具定义原文'),
      disabled: !preview,
      click: () => onOpenPreview('tools'),
    },
  ]

  const mcpServers = preview?.sources.mcp ?? []
  const allMcpUnavailable = mcpServers.length > 0 && mcpServers.every(server => server.status === 'unavailable')
  const directMcpCount = mcpServers.flatMap(server => server.tools).filter(tool => tool.exposure === 'direct').length
  const deferredMcpCount = mcpServers.flatMap(server => server.tools).filter(tool => tool.exposure === 'deferred').length
  const mcpAttributedTokens = mcpServers.reduce((sum, server) => sum + (server.estimatedTokens ?? 0), 0)

  const mcpTag = !preview
    ? ''
    : mcpServers.length === 0
      ? uiText('{{count}} 个服务', { count: 0 })
      : allMcpUnavailable
        ? uiText('{{count}} 个服务 · 待读取声明', { count: mcpServers.length })
        : `${uiText('{{count}} 个服务', { count: mcpServers.length })} · ${uiText('{{direct}} 直接 · {{deferred}} 按需', { direct: directMcpCount, deferred: deferredMcpCount })}`

  const mcpTok = !preview
    ? '—'
    : allMcpUnavailable
      ? uiText('待读取声明')
      : mcpAttributedTokens > 0
        ? uiText('归属 ~{{tokens}} tok', { tokens: mcpAttributedTokens.toLocaleString() })
        : uiText('0 直接 tok')

  const subagents = preview?.sources.subagents
  const subagentTag = !preview
    ? ''
    : !subagents || subagents.status === 'ready'
      ? uiText('{{count}} 个可派遣', { count: subagents?.entries.length ?? 0 })
      : subagents.status === 'external'
        ? uiText('由外部运行时管理')
        : subagents.status === 'disabled'
          ? uiText('未启用派遣工具')
          : uiText('暂无内容')

  const subagentTok = !preview
    ? '—'
    : subagents && subagents.estimatedTokens > 0
      ? uiText('归属 ~{{tokens}} tok', { tokens: subagents.estimatedTokens.toLocaleString() })
      : '0 tok'

  const totalPluginTokens = attributedPlugins.reduce((sum, plugin) => sum + plugin.estimatedTokens, 0)
  const allPluginsUiOnly = attributedPlugins.length > 0 && attributedPlugins.every(plugin => plugin.uiOnly)
  const pluginTok = !preview
    ? '—'
    : totalPluginTokens > 0
      ? uiText('归属 ~{{tokens}} tok', { tokens: totalPluginTokens.toLocaleString() })
      : allPluginsUiOnly
        ? uiText('仅界面 · 0 tok')
        : uiText('不重复计数')

  const attributionRows = [
    {
      name: uiText('子智能体'),
      tag: subagentTag,
      tok: subagentTok,
      link: uiText('查看明细 ›'),
      ariaLabel: uiText('查看子智能体来源'),
      disabled: !preview,
      click: () => onOpenPreview('subagents'),
    },
    {
      name: uiText('MCP 服务'),
      tag: mcpTag,
      tok: mcpTok,
      link: uiText('查看明细 ›'),
      ariaLabel: uiText('查看 MCP 来源'),
      disabled: !preview,
      click: () => onOpenPreview('mcp'),
    },
    {
      name: uiText('插件'),
      tag: preview ? uiText('{{count}} 个来源', { count: attributedPlugins.length }) : '',
      tok: pluginTok,
      link: uiText('查看明细 ›'),
      ariaLabel: uiText('查看插件来源'),
      disabled: !preview,
      click: () => onOpenPreview('plugins'),
    },
  ]

  const sectionHeaderStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'baseline',
    gap: '12px',
    padding: '0 2px',
    marginBottom: '8px',
  }

  const rowStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: '11px',
    minHeight: '42px',
    padding: '8px 4px',
    borderBottom: '1px solid var(--border-subtle)',
    flexWrap: 'wrap',
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div>
        <div style={sectionHeaderStyle}>
          <span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--text-tertiary)' }}>
              {uiText('当前配置预览')}
            </span>
            {sceneOptions && sceneOptions.length > 1 && onSelectScene && (
              <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  aria-label={uiText('切换预览场景')}
                  aria-expanded={sceneMenuOpen}
                  onClick={() => setSceneMenuOpen((open) => !open)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    height: '20px',
                    padding: '0 7px',
                    borderRadius: '5px',
                    border: '1px solid var(--border-subtle)',
                    background: selectedSceneId && selectedSceneId !== 'default' ? 'var(--accent-soft)' : 'var(--surface-2)',
                    color: selectedSceneId && selectedSceneId !== 'default' ? 'var(--accent)' : 'var(--text-secondary)',
                    fontSize: '11px',
                    cursor: 'pointer',
                  }}
                >
                  <span>{sceneOptions.find((option) => option.id === selectedSceneId)?.label ?? sceneOptions[0]!.label}</span>
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                {sceneMenuOpen && (
                  <AnchoredPopup
                    onDismiss={() => setSceneMenuOpen(false)}
                    role="menu"
                    aria-label={uiText('切换预览场景')}
                    style={{
                      position: 'absolute',
                      left: 0,
                      top: 'calc(100% + 5px)',
                      minWidth: '210px',
                      maxWidth: '280px',
                      maxHeight: '280px',
                      overflowY: 'auto',
                      background: 'var(--surface-elevated)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: '10px',
                      boxShadow: 'var(--shadow-pop)',
                      padding: '5px',
                      zIndex: 95,
                    }}
                  >
                    {sceneOptions.map((option) => {
                      const active = (selectedSceneId ?? 'default') === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => {
                            onSelectScene(option.id)
                            setSceneMenuOpen(false)
                          }}
                          style={{
                            width: '100%',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            minHeight: '28px',
                            padding: '4px 9px',
                            border: 0,
                            borderRadius: '7px',
                            background: active ? 'var(--selected)' : 'transparent',
                            color: 'var(--text-primary)',
                            fontSize: '12px',
                            textAlign: 'left',
                            cursor: 'pointer',
                          }}
                        >
                          <span>{option.label}</span>
                        </button>
                      )
                    })}
                  </AnchoredPopup>
                )}
              </span>
            )}
          </span>
          <span style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: 'var(--text-faint)', fontVariantNumeric: 'tabular-nums' }}>
            <span>{prefixText}</span>
            {preview && (
              <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
                <button
                  type="button"
                  aria-label={uiText('切换参考容量')}
                  aria-expanded={menuOpen}
                  onClick={() => setMenuOpen(open => !open)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '3px',
                    height: '20px',
                    padding: '0 6px',
                    borderRadius: '5px',
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-2)',
                    color: 'var(--text-secondary)',
                    fontSize: '11px',
                    fontVariantNumeric: 'tabular-nums',
                    cursor: 'pointer',
                  }}
                >
                  <span>{resolvedCapacity.label}</span>
                  <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
                {menuOpen && (
                  <AnchoredPopup
                    onDismiss={() => setMenuOpen(false)}
                    role="menu"
                    aria-label={uiText('切换参考容量')}
                    style={{
                      position: 'absolute',
                      right: 0,
                      top: 'calc(100% + 5px)',
                      minWidth: '228px',
                      maxWidth: '300px',
                      maxHeight: '300px',
                      overflowY: 'auto',
                      background: 'var(--surface-elevated)',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: '10px',
                      boxShadow: 'var(--shadow-pop)',
                      padding: '5px',
                      zIndex: 95,
                    }}
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={choice.mode === 'auto'}
                      onClick={() => selectChoice({ mode: 'auto' })}
                      style={{
                        width: '100%',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-start',
                        gap: '2px',
                        padding: '6px 9px',
                        borderRadius: '7px',
                        background: choice.mode === 'auto' ? 'var(--selected)' : 'transparent',
                        color: 'var(--text-primary)',
                        fontSize: '12px',
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ width: '100%', display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                        <span>{uiText(mainScene ? '跟随会话模型' : '跟随智能体模型')}</span>
                        {activeModelCapacity !== null && (
                          <span style={{ fontFamily: MONO, fontSize: '11px', color: 'var(--text-tertiary)' }}>
                            {formatCompactCapacity(activeModelCapacity)}
                          </span>
                        )}
                      </span>
                      {activeModelCapacity === null && (
                        <span style={{ fontSize: '10.5px', color: 'var(--text-tertiary)' }}>
                          {uiText('当前模型未声明容量 · 默认参考 512K')}
                        </span>
                      )}
                    </button>

                    <div style={{ fontSize: '10.5px', color: 'var(--text-faint)', padding: '6px 9px 2px' }}>
                      {uiText('预设参考容量')}
                    </div>
                    {REFERENCE_CAPACITY_PRESETS.map(preset => {
                      const active = choice.mode === 'preset' && choice.tokens === preset.tokens
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => selectChoice({ mode: 'preset', label: preset.label, tokens: preset.tokens })}
                          style={{
                            width: '100%',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            height: '28px',
                            padding: '0 9px',
                            borderRadius: '7px',
                            background: active ? 'var(--selected)' : 'transparent',
                            color: 'var(--text-primary)',
                            fontSize: '12px',
                            cursor: 'pointer',
                          }}
                        >
                          <span>{preset.label}</span>
                          <span style={{ fontFamily: MONO, fontSize: '11px', color: 'var(--text-tertiary)' }}>
                            {preset.tokens.toLocaleString()}
                          </span>
                        </button>
                      )
                    })}

                    {registeredModels.length > 0 && (
                      <>
                        <div style={{ height: '1px', background: 'var(--border-subtle)', margin: '5px 6px' }} />
                        <div style={{ fontSize: '10.5px', color: 'var(--text-faint)', padding: '4px 9px 2px' }}>
                          {uiText('已登记模型')}
                        </div>
                        {registeredModels.map(model => {
                          const active = choice.mode === 'model' && choice.modelKey === model.id
                          return (
                            <button
                              key={model.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={active}
                              onClick={() => selectChoice({ mode: 'model', modelKey: model.id, label: model.label, tokens: model.tokens })}
                              style={{
                                width: '100%',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: '8px',
                                height: '28px',
                                padding: '0 9px',
                                borderRadius: '7px',
                                background: active ? 'var(--selected)' : 'transparent',
                                color: 'var(--text-primary)',
                                fontSize: '12px',
                                cursor: 'pointer',
                              }}
                            >
                              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {model.label}
                              </span>
                              <span style={{ flex: 'none', fontFamily: MONO, fontSize: '11px', color: 'var(--text-tertiary)' }}>
                                {formatCompactCapacity(model.tokens)}
                              </span>
                            </button>
                          )
                        })}
                      </>
                    )}
                  </AnchoredPopup>
                )}
              </span>
            )}
            {preview && (
              <button
                type="button"
                aria-label={uiText('预览范围')}
                data-hbs-tooltip={[uiText('这里估算开场配置。实际请求见上下文账本，用量以渠道记录为准。'),
                  ...preview.omissions.map(reason => uiText(reason))].join(' · ')}
                style={{ color: 'var(--text-tertiary)', cursor: 'help', padding: '0 2px' }}
              >
                ⓘ
              </button>
            )}
          </span>
          {error && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              style={{ flex: 'none', fontSize: '11.5px', color: 'var(--accent)', cursor: 'pointer', whiteSpace: 'nowrap' }}
            >
              {uiText('重试')}
            </button>
          )}
        </div>

        {preview && resolvedCapacity.tokens > 0 && (
          <div
            style={{
              height: '6px',
              borderRadius: '3px',
              background: 'var(--surface-2)',
              overflow: 'hidden',
              display: 'flex',
              margin: '0 2px 6px',
            }}
          >
            {segments.filter(seg => seg.tokens > 0).map(seg => {
              const rawPct = (seg.tokens / resolvedCapacity.tokens) * 100
              return (
                <div
                  key={seg.key}
                  title={`${seg.label}: ~${seg.tokens.toLocaleString()} tok`}
                  style={{
                    height: '100%',
                    width: `${Math.min(100, Math.max(0.4, rawPct))}%`,
                    background: seg.color,
                  }}
                />
              )
            })}
          </div>
        )}

        {pctText && (
          <div style={{ fontSize: '11px', color: 'var(--text-faint)', padding: '0 2px 9px', fontVariantNumeric: 'tabular-nums' }}>
            {pctText}
          </div>
        )}

        {mainRows.map((row, idx) => (
          <div key={idx} style={rowStyle}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: 'none', maxWidth: '250px', minWidth: 0 }}>
              <span style={{ flex: 'none', width: '7px', height: '7px', borderRadius: '50%', background: row.dot }} />
              <span
                title={row.name}
                style={{ fontSize: '12.5px', color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {row.name}
              </span>
            </span>
            <span data-hbs-tooltip={row.tag || undefined} style={{ flex: 1, minWidth: '60px', fontSize: '11.5px', color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {row.tag}
            </span>
            <span style={{ flex: 'none', minWidth: '84px', textAlign: 'right', fontSize: '11.5px', color: 'var(--text-secondary)', fontFamily: MONO, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {row.tok}
            </span>
            <button
              ref={row.anchor}
              data-hbs-tooltip={row.tooltip}
              type="button"
              aria-label={row.ariaLabel}
              disabled={row.disabled}
              onClick={row.click}
              style={{
                display: 'inline-block',
                flex: 'none',
                minWidth: '88px',
                marginLeft: 'auto',
                textAlign: 'right',
                fontSize: '11.5px',
                color: 'var(--accent)',
                cursor: row.disabled ? 'default' : 'pointer',
                opacity: row.disabled ? 0.5 : 1,
                whiteSpace: 'nowrap',
              }}
            >
              {row.link}
            </button>
            {row.anchor && modelTip.open && (
              <div style={{ display: 'flex', flexBasis: '100%', minWidth: 0 }}>
                <OnboardingCoachmark open anchorRef={row.anchor} placement="inline"
                  coachmarkId="model-tuning" message={modelTipText} dismissLabel={uiText('关闭提示')} onDismiss={modelTip.dismiss} />
              </div>
            )}
          </div>
        ))}
      </div>

      {preview?.workspace && (
        <div>
          <div style={sectionHeaderStyle}>
            <span style={{ flex: 1, minWidth: 0, fontSize: '11px', fontWeight: 500, color: 'var(--text-tertiary)' }}>
              {uiText('工作区上下文 · {{name}}', { name: preview.workspace.folderName })}
            </span>
            <span style={{ flex: 'none', fontSize: '11px', color: 'var(--text-faint)', fontFamily: MONO, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {tokenText(preview.workspace.totalTokens)}
            </span>
          </div>
          {preview.workspace.entries.map((entry, idx) => (
            <div key={entry.id} style={rowStyle}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: 'none', maxWidth: '250px', minWidth: 0 }}>
                <span style={{ flex: 'none', width: '7px', height: '7px', borderRadius: '50%', background: 'color-mix(in srgb, var(--accent) 55%, var(--success))' }} />
                <span
                  title={uiText(entry.title)}
                  style={{ fontSize: '12.5px', color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                >
                  {uiText(entry.title)}
                </span>
              </span>
              <span style={{ flex: 1, minWidth: '60px', fontSize: '11.5px', color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {uiText(entry.tag)}
              </span>
              <span style={{ flex: 'none', minWidth: '84px', textAlign: 'right', fontSize: '11.5px', color: 'var(--text-secondary)', fontFamily: MONO, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                {tokenText(entry.estimatedTokens)}
              </span>
              <button
                type="button"
                aria-label={idx === 0 ? uiText('查看工作区上下文原文') : `${uiText('查看工作区上下文原文')} · ${uiText(entry.title)}`}
                onClick={() => {
                  if (onOpenWorkspaceEntry) onOpenWorkspaceEntry(entry.id)
                  else onOpenPreview('workspace')
                }}
                style={{
                  display: 'inline-block',
                  flex: 'none',
                  minWidth: '88px',
                  marginLeft: 'auto',
                  textAlign: 'right',
                  fontSize: '11.5px',
                  color: 'var(--accent)',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                {uiText('查看原文 ›')}
              </button>
            </div>
          ))}
        </div>
      )}

      <div>
        <div style={sectionHeaderStyle}>
          <span style={{ flex: 1, minWidth: 0, fontSize: '11px', fontWeight: 500, color: 'var(--text-tertiary)' }}>
            {uiText('来源归因')}
          </span>
          <span style={{ flex: 'none', fontSize: '11px', color: 'var(--text-faint)', whiteSpace: 'nowrap' }}>
            {uiText('含于上方构成，不重复计入总和')}
          </span>
        </div>
        {attributionRows.map((row, idx) => (
          <div key={idx} style={rowStyle}>
            <span
              title={row.name}
              style={{ flex: 'none', maxWidth: '220px', fontSize: '12.5px', color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            >
              {row.name}
            </span>
            <span style={{ flex: 1, minWidth: '80px', fontSize: '11.5px', color: 'var(--text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {row.tag}
            </span>
            <span style={{ flex: 'none', minWidth: '104px', textAlign: 'right', fontSize: '11.5px', color: 'var(--text-secondary)', fontFamily: MONO, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {row.tok}
            </span>
            <button
              type="button"
              aria-label={row.ariaLabel}
              disabled={row.disabled}
              onClick={row.click}
              style={{
                display: 'inline-block',
                flex: 'none',
                minWidth: '88px',
                marginLeft: 'auto',
                textAlign: 'right',
                fontSize: '11.5px',
                color: 'var(--accent)',
                cursor: row.disabled ? 'default' : 'pointer',
                opacity: row.disabled ? 0.5 : 1,
                whiteSpace: 'nowrap',
              }}
            >
              {row.link}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
