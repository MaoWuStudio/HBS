// SPDX-License-Identifier: MPL-2.0
import { ThemedSelect } from '@/components/ui/ThemedSelect'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FlaskConical,
  Pencil,
  Plus,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  BUILTIN_REGEX_RULE_PACKS,
  compileRulePattern,
  createStreamingVaultRehydrator,
  evaluateRegexPipeline,
  REGEX_SCOPE_TIERS,
  REGEX_STAGES,
  RegexSessionVault,
  type RegexAction,
  type RegexHighlightMatch,
  type RegexMatchMode,
  type RegexRule,
  type RegexRulePack,
  type RegexScope,
  type RegexScopeTier,
  type RegexStage,
} from '@shared/regex'
import {
  exportRegexRulesToJson,
  importRegexRulesFromJson,
  saveRegexRulesUpdate,
  useEffectiveRegexPacks,
  useRegexRulesSnapshot,
} from '@/features/regex/regexRulesStore'
import { useInstalledExtensions } from '@/features/extensions/ExtensionRegistry'
import { useWorkbenchStore } from '@/store'
import { useNativeSurfaceOverlay } from '@/features/workbench/nativeSurfaceVisibility'
import { usePrototypeText } from '@/i18n/usePrototypeText'
import { usePrototypeUi } from '../shell/PrototypeUi'
import { hasDroppedFiles, useGlobalDragReset } from '@/lib/useGlobalDragReset'
import './RegexSettingsSection.css'

type SourceFilter = 'all' | 'user' | 'builtin' | 'plugin'

const STAGE_LABELS: Record<RegexStage, string> = {
  user_input: '发送消息时',
  tool_read: '读取文件与工具时',
  prompt_projection: '发往模型前',
  output_persist: '回复与写文件时',
  display: '仅界面显示',
  tts: '语音朗读时',
}

const STAGE_TOOLTIPS: Record<RegexStage, string> = {
  user_input: '用户发送消息或追加指令进入会话前处理',
  tool_read: 'AI 读取本地文件、附件、搜索或抓取网页结果前处理',
  prompt_projection: '每次向模型发起请求及上下文压缩前动态处理，不改写本地原记录',
  output_persist: 'AI 回复结束保存及调用写入/编辑文件工具的新正文格式化',
  display: '仅改变界面渲染显示，复制与原始消息内容保持不变',
  tts: '送入语音合成朗读前清理符号、链接与代码块',
}

const VAULT_CAPABLE_STAGES: readonly RegexStage[] = [
  'user_input',
  'tool_read',
  'prompt_projection',
]

const SCOPE_TIER_LABELS: Record<RegexScopeTier, string> = {
  global: '全局',
  scene: '场景',
  workspace: '指定工作区',
  files: '指定文件',
}

const SCENE_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: 'chat', label: '常规对话 (chat)' },
  { id: 'secretary', label: '秘书会话 (secretary)' },
]

interface SandboxSamplePreset {
  readonly id: string
  readonly label: string
  readonly stage: RegexStage
  readonly text: string
}

const SANDBOX_SAMPLE_PRESETS: readonly SandboxSamplePreset[] = [
  {
    id: 'privacy',
    label: '示例：证件与联系方式',
    stage: 'prompt_projection',
    text: '联系人王建国，手机号 13812345678，身份证 110108199005121234，邮箱 wang@example.com。',
  },
  {
    id: 'official',
    label: '示例：公文发文字号',
    stage: 'output_persist',
    text: '根据市办[2026]12号与政发(2025)8号文件要求执行。\n```ts\nconst raw = "市办[2026]12号";\n```',
  },
  {
    id: 'tts',
    label: '示例：Markdown 朗读',
    stage: 'tts',
    text: '## 会议纪要\n请查阅 [说明文档](https://example.com/docs) 与 **重点事项** https://example.com/raw\n```ts\nconst keepCode = true\n```',
  },
]

interface QuickRuleTemplate {
  readonly id: string
  readonly label: string
  readonly apply: (draft: RuleDraft) => RuleDraft
}

const QUICK_RULE_TEMPLATES: readonly QuickRuleTemplate[] = [
  {
    id: 'vault-dict',
    label: '隐私词表脱敏',
    apply: (draft) => ({
      ...draft,
      matchMode: 'dictionary',
      pattern: '',
      actionType: 'vault',
      vaultCategory: draft.vaultCategory || '人名',
      vaultRemoteOnly: true,
      stages: ['prompt_projection', 'tool_read'],
      skipCodeBlocks: false,
    }),
  },
  {
    id: 'vault-regex',
    label: '正则隐私脱敏',
    apply: (draft) => ({
      ...draft,
      matchMode: 'regex',
      actionType: 'vault',
      vaultCategory: draft.vaultCategory || '敏感号',
      vaultRemoteOnly: true,
      stages: ['prompt_projection', 'tool_read'],
      skipCodeBlocks: false,
    }),
  },
  {
    id: 'display-tts-clean',
    label: '显示与朗读净化',
    apply: (draft) => ({
      ...draft,
      matchMode: 'regex',
      actionType: 'replace',
      replacement: '',
      stages: ['display', 'tts'],
      skipCodeBlocks: true,
    }),
  },
  {
    id: 'output-format',
    label: '公文与落盘格式',
    apply: (draft) => ({
      ...draft,
      matchMode: 'regex',
      actionType: 'replace',
      stages: ['output_persist'],
      skipCodeBlocks: true,
    }),
  },
  {
    id: 'hook-block',
    label: '敏感词拦截',
    apply: (draft) => ({
      ...draft,
      matchMode: 'regex',
      actionType: 'hook',
      hookEffect: 'block',
      stages: ['user_input', 'tool_read'],
      skipCodeBlocks: false,
    }),
  },
]

function splitMultilineList(raw: string): string[] {
  return raw
    .split(/[\r\n,，]+/gu)
    .map((item) => item.trim())
    .filter(Boolean)
}

function summarizeScope(scope: RegexScope, uiText: (value: string) => string): string {
  if (scope.tier === 'global') return uiText('全局')
  if (scope.tier === 'scene') {
    const items = scope.sceneMatchers ?? []
    return items.length ? `${uiText('场景')} · ${items.slice(0, 2).join(', ')}${items.length > 2 ? '…' : ''}` : uiText('场景')
  }
  if (scope.tier === 'workspace') {
    const items = scope.workspacePaths ?? []
    if (!items.length) return uiText('指定工作区')
    const short = items[0]!.split(/[\\/]/u).filter(Boolean).pop() ?? items[0]!
    return `${uiText('工作区')} · ${short}${items.length > 1 ? ` +${items.length - 1}` : ''}`
  }
  const globs = scope.fileGlobs ?? []
  return globs.length ? `${uiText('文件')} · ${globs.slice(0, 2).join(', ')}${globs.length > 2 ? '…' : ''}` : uiText('指定文件')
}

function renderHighlightedSource(
  source: string,
  matches: readonly RegexHighlightMatch[],
): ReactNode {
  if (!source) return null
  if (matches.length === 0) return source
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const [index, hit] of matches.entries()) {
    if (hit.start < cursor) continue
    if (hit.start > cursor) {
      nodes.push(<span key={`t-${index}`}>{source.slice(cursor, hit.start)}</span>)
    }
    const cls = hit.actionType === 'vault'
      ? 'hbs-regex-mark hbs-regex-mark--vault'
      : hit.actionType === 'hook'
        ? 'hbs-regex-mark hbs-regex-mark--hook'
        : 'hbs-regex-mark'
    nodes.push(
      <mark
        key={`m-${index}`}
        className={cls}
        title={`${hit.ruleName} → ${hit.replacementText || '（删除）'}`}
      >
        {source.slice(hit.start, hit.end)}
      </mark>,
    )
    cursor = hit.end
  }
  if (cursor < source.length) {
    nodes.push(<span key="tail">{source.slice(cursor)}</span>)
  }
  return nodes
}

interface PackDraft {
  readonly isNew: boolean
  readonly id: string
  readonly name: string
  readonly description: string
  readonly scope: RegexScope
}

interface OverrideScopeDraft {
  readonly packId: string
  readonly packName: string
  readonly source: 'builtin' | 'plugin'
  readonly scope: RegexScope
  readonly hasExistingOverride: boolean
}

interface RuleDraft {
  readonly packId: string
  readonly isNew: boolean
  readonly id: string
  readonly name: string
  readonly description: string
  readonly enabled: boolean
  readonly matchMode: RegexMatchMode
  readonly pattern: string
  readonly flags: string
  readonly dictionaryText: string
  readonly stages: readonly RegexStage[]
  readonly actionType: RegexAction['type']
  readonly replacement: string
  readonly vaultCategory: string
  readonly vaultRemoteOnly: boolean
  readonly hookEffect: 'block' | 'inject_context'
  readonly hookReason: string
  readonly hookAdditionalContext: string
  readonly skipCodeBlocks: boolean
  readonly overrideScope: boolean
  readonly scope: RegexScope
}

function createEmptyRuleDraft(packId: string): RuleDraft {
  return {
    packId,
    isNew: true,
    id: `rule-${Date.now().toString(36)}`,
    name: '',
    description: '',
    enabled: true,
    matchMode: 'regex',
    pattern: '',
    flags: 'gu',
    dictionaryText: '',
    stages: ['display'],
    actionType: 'replace',
    replacement: '',
    vaultCategory: '人名',
    vaultRemoteOnly: true,
    hookEffect: 'block',
    hookReason: '',
    hookAdditionalContext: '',
    skipCodeBlocks: true,
    overrideScope: false,
    scope: { tier: 'global' },
  }
}

function ruleToDraft(packId: string, rule: RegexRule): RuleDraft {
  return {
    packId,
    isNew: false,
    id: rule.id,
    name: rule.name,
    description: rule.description ?? '',
    enabled: rule.enabled,
    matchMode: rule.matchMode,
    pattern: rule.pattern,
    flags: rule.flags ?? 'gu',
    dictionaryText: (rule.dictionary ?? []).join('\n'),
    stages: rule.stages,
    actionType: rule.action.type,
    replacement: rule.action.type === 'replace' ? rule.action.replacement : '',
    vaultCategory: rule.action.type === 'vault' ? rule.action.category : '人名',
    vaultRemoteOnly: rule.action.type === 'vault' ? rule.action.remoteOnly !== false : true,
    hookEffect: rule.action.type === 'hook' ? rule.action.effect : 'block',
    hookReason: rule.action.type === 'hook' ? rule.action.reason ?? '' : '',
    hookAdditionalContext: rule.action.type === 'hook' ? rule.action.additionalContext ?? '' : '',
    skipCodeBlocks: rule.skipCodeBlocks,
    overrideScope: Boolean(rule.scope),
    scope: rule.scope ?? { tier: 'global' },
  }
}

function draftToRule(draft: RuleDraft): RegexRule {
  let action: RegexAction
  if (draft.actionType === 'vault') {
    action = {
      type: 'vault',
      category: draft.vaultCategory.trim() || '实体',
      remoteOnly: draft.vaultRemoteOnly,
    }
  } else if (draft.actionType === 'hook') {
    action = {
      type: 'hook',
      effect: draft.hookEffect,
      ...(draft.hookEffect === 'block' && draft.hookReason.trim() ? { reason: draft.hookReason.trim() } : {}),
      ...(draft.hookEffect === 'inject_context' && draft.hookAdditionalContext.trim()
        ? { additionalContext: draft.hookAdditionalContext.trim() }
        : {}),
    }
  } else {
    action = { type: 'replace', replacement: draft.replacement }
  }

  const dictionary = splitMultilineList(draft.dictionaryText)
  return {
    id: draft.id,
    name: draft.name.trim(),
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    enabled: draft.enabled,
    matchMode: draft.matchMode,
    pattern: draft.matchMode === 'regex' ? draft.pattern : '',
    ...(draft.flags.trim() ? { flags: draft.flags.trim() } : {}),
    ...(draft.matchMode === 'dictionary' ? { dictionary } : {}),
    stages: draft.stages,
    action,
    skipCodeBlocks: draft.skipCodeBlocks,
    ...(draft.overrideScope ? { scope: draft.scope } : {}),
  }
}

function buildRuleInlineSample(draft: RuleDraft): string {
  if (draft.matchMode === 'dictionary') {
    const terms = splitMultilineList(draft.dictionaryText)
    if (terms.length > 0) {
      return `请协助核对 ${terms.slice(0, 2).join(' 与 ')} 的相关材料。`
    }
  }
  if (draft.actionType === 'vault') {
    return '联系人王建国，手机号 13812345678，身份证 110108199005121234。'
  }
  if (draft.stages.includes('output_persist')) {
    return '请按市办[2026]12号文件要求办理。'
  }
  if (draft.actionType === 'hook') {
    return '测试触发词：请检查本段敏感内容。'
  }
  return '测试正文内容，含行内代码 `const keep = 1` 与示例文本。'
}

type ScopeListKey = 'sceneMatchers' | 'workspacePaths' | 'fileGlobs' | 'modelMatchers'

function ScopeEditorFields({
  scope,
  onChange,
  workspaces,
  extensionScenes,
}: {
  scope: RegexScope
  onChange: (next: RegexScope) => void
  workspaces: readonly { readonly id: string; readonly name: string; readonly path: string }[]
  extensionScenes: readonly { readonly id: string; readonly label: string }[]
}) {
  const uiText = usePrototypeText()
  const tierId = useId()
  const valueId = useId()
  const [initiallyExpanded] = useState(() =>
    scope.minDepth !== undefined || scope.maxDepth !== undefined || (scope.modelMatchers?.length ?? 0) > 0,
  )
  const [draft, setDraft] = useState<{ key: ScopeListKey; text: string } | null>(null)

  // Keep separators and caret position intact while the preview and save action use parsed values.
  const listInput = (key: ScopeListKey, separator: string) => ({
    value: draft?.key === key ? draft.text : (scope[key] ?? []).join(separator),
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const text = event.currentTarget.value
      setDraft({ key, text })
      const items = splitMultilineList(text)
      const { [key]: _previous, ...rest } = scope
      onChange(items.length ? { ...rest, [key]: items } : rest)
    },
    onBlur: () => setDraft(null),
  })

  const toggleScene = (sceneId: string) => {
    const existing = scope.sceneMatchers ?? []
    const next = existing.includes(sceneId)
      ? existing.filter((item) => item !== sceneId)
      : [...existing, sceneId]
    onChange({ ...scope, tier: 'scene', sceneMatchers: next })
  }

  const toggleWorkspace = (workspacePath: string) => {
    const existing = scope.workspacePaths ?? []
    const next = existing.includes(workspacePath)
      ? existing.filter((item) => item !== workspacePath)
      : [...existing, workspacePath]
    onChange({ ...scope, tier: 'workspace', workspacePaths: next })
  }

  return (
    <div className="hbs-regex-field">
      <label className="hbs-regex-label" htmlFor={tierId}>{uiText('适用范围')}</label>
      <div className="hbs-regex-segmented" id={tierId} role="group" aria-label={uiText('适用范围')}>
        {REGEX_SCOPE_TIERS.map((tier) => (
          <button
            key={tier}
            type="button"
            aria-pressed={scope.tier === tier}
            onClick={() => onChange({ ...scope, tier })}
          >
            {uiText(SCOPE_TIER_LABELS[tier])}
          </button>
        ))}
      </div>

      {scope.tier === 'scene' && (
        <div className="hbs-regex-field">
          <div className="hbs-regex-chips">
            {[...SCENE_PRESETS, ...extensionScenes].map((scene) => (
              <button
                key={scene.id}
                type="button"
                className="hbs-regex-chip"
                aria-pressed={(scope.sceneMatchers ?? []).includes(scene.id)}
                onClick={() => toggleScene(scene.id)}
              >
                {uiText(scene.label)}
              </button>
            ))}
          </div>
          <input
            id={valueId}
            className="hbs-regex-input hbs-regex-input--mono"
            placeholder="chat, secretary, slot:ext/id"
            {...listInput('sceneMatchers', ', ')}
          />
        </div>
      )}

      {scope.tier === 'workspace' && (
        <div className="hbs-regex-field">
          {workspaces.length > 0 && (
            <div className="hbs-regex-chips">
              {workspaces.map((ws) => (
                <button
                  key={ws.id}
                  type="button"
                  className="hbs-regex-chip"
                  aria-pressed={(scope.workspacePaths ?? []).includes(ws.path)}
                  onClick={() => toggleWorkspace(ws.path)}
                >
                  {ws.name}
                </button>
              ))}
            </div>
          )}
          <textarea
            id={valueId}
            className="hbs-regex-textarea hbs-regex-textarea--mono hbs-regex-textarea--compact"
            placeholder={uiText('每行一个工作区路径，例如 D:/政务材料')}
            {...listInput('workspacePaths', '\n')}
          />
        </div>
      )}

      {scope.tier === 'files' && (
        <textarea
          id={valueId}
          className="hbs-regex-textarea hbs-regex-textarea--mono hbs-regex-textarea--compact"
          placeholder={uiText('每行一个文件路径或通配符，例如 *.docx 或 合同_*.md')}
          {...listInput('fileGlobs', '\n')}
        />
      )}

      <details className="hbs-regex-advanced" open={initiallyExpanded}>
        <summary>{uiText('高级筛选（历史消息深度与指定模型）')}</summary>
        <div className="hbs-regex-field" style={{ gap: 10 }}>
          <div className="hbs-regex-field-row">
            <div className="hbs-regex-field">
              <label className="hbs-regex-label">{uiText('最小历史深度')}</label>
              <input
                type="number"
                min={0}
                className="hbs-regex-input"
                placeholder="0"
                value={scope.minDepth ?? ''}
                onChange={(event) => {
                  const raw = event.currentTarget.value.trim()
                  const parsed = raw ? Number(raw) : undefined
                  const next = { ...scope }
                  if (parsed !== undefined && Number.isInteger(parsed) && parsed >= 0) {
                    onChange({ ...next, minDepth: parsed })
                  } else {
                    const { minDepth: _drop, ...rest } = next
                    onChange(rest)
                  }
                }}
              />
            </div>
            <div className="hbs-regex-field">
              <label className="hbs-regex-label">{uiText('最大历史深度')}</label>
              <input
                type="number"
                min={0}
                className="hbs-regex-input"
                placeholder={uiText('不限')}
                value={scope.maxDepth ?? ''}
                onChange={(event) => {
                  const raw = event.currentTarget.value.trim()
                  const parsed = raw ? Number(raw) : undefined
                  const next = { ...scope }
                  if (parsed !== undefined && Number.isInteger(parsed) && parsed >= 0) {
                    onChange({ ...next, maxDepth: parsed })
                  } else {
                    const { maxDepth: _drop, ...rest } = next
                    onChange(rest)
                  }
                }}
              />
            </div>
          </div>
          <div className="hbs-regex-field">
            <label className="hbs-regex-label">{uiText('仅匹配指定模型（可选，逗号分隔通配符）')}</label>
            <input
              className="hbs-regex-input hbs-regex-input--mono"
              placeholder="gpt-*, claude-*, deepseek-*"
              {...listInput('modelMatchers', ', ')}
            />
          </div>
        </div>
      </details>
    </div>
  )
}

export function RegexSettingsSection() {
  const uiText = usePrototypeText()
  const ui = usePrototypeUi()
  const snapshot = useRegexRulesSnapshot()
  const effectivePacks = useEffectiveRegexPacks()
  const workspaces = useWorkbenchStore((state) => state.workspaces)
  const { extensions } = useInstalledExtensions()

  const [filter, setFilter] = useState<SourceFilter>('all')
  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>({})
  const [packDraft, setPackDraft] = useState<PackDraft | null>(null)
  const [overrideScopeDraft, setOverrideScopeDraft] = useState<OverrideScopeDraft | null>(null)
  const [ruleDraft, setRuleDraft] = useState<RuleDraft | null>(null)
  const [ruleTestText, setRuleTestText] = useState('')
  const [dropActive, setDropActive] = useState(false)

  // On-demand Pipeline Test Modal state (clean empty default, zero hardcoded placeholders)
  const [sandboxOpen, setSandboxOpen] = useState(false)
  const [sandboxStage, setSandboxStage] = useState<RegexStage>('prompt_projection')
  const [sandboxText, setSandboxText] = useState('')
  const [sandboxScene, setSandboxScene] = useState('chat')
  const [sandboxWorkspace, setSandboxWorkspace] = useState('')
  const [sandboxFilePath, setSandboxFilePath] = useState('')
  const [sandboxRemote, setSandboxRemote] = useState(true)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const modalOpen = Boolean(packDraft || overrideScopeDraft || ruleDraft || sandboxOpen)
  useNativeSurfaceOverlay(modalOpen)
  const clearDrop = useCallback(() => setDropActive(false), [])
  useGlobalDragReset(dropActive, clearDrop)

  useEffect(() => {
    if (!modalOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPackDraft(null)
        setOverrideScopeDraft(null)
        setRuleDraft(null)
        setSandboxOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [modalOpen])

  const extensionScenes = useMemo(
    () => extensions
      .filter((ext) => ext.enabled)
      .flatMap((ext) => [
        { id: `extension:${ext.id}`, label: `${ext.name}` },
        ...(ext.contributes.workspaceSlots ?? []).map((slot) => ({
          id: `slot:${ext.id}/${slot.id}`,
          label: `${ext.name} · ${slot.name}`,
        })),
      ]),
    [extensions],
  )

  const userPacks = useMemo(() => effectivePacks.filter((pack) => pack.source === 'user'), [effectivePacks])
  const builtinPacks = useMemo(() => effectivePacks.filter((pack) => pack.source === 'builtin'), [effectivePacks])
  const pluginPacks = useMemo(() => effectivePacks.filter((pack) => pack.source === 'plugin'), [effectivePacks])

  const ruleNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const pack of effectivePacks) {
      for (const rule of pack.rules) {
        map.set(rule.id, rule.name)
      }
    }
    return map
  }, [effectivePacks])

  const openRuleEditor = (draft: RuleDraft) => {
    setRuleDraft(draft)
    setRuleTestText('')
  }

  const openSandbox = (initialStage?: RegexStage) => {
    if (initialStage) {
      setSandboxStage(initialStage)
    } else {
      const hasVaultEnabled = effectivePacks.some(
        (pack) => pack.enabled && pack.rules.some((rule) => rule.enabled && rule.action.type === 'vault'),
      )
      setSandboxStage(hasVaultEnabled ? 'prompt_projection' : 'tts')
    }
    setSandboxOpen(true)
  }

  const toggleExpand = (packId: string) => {
    setExpandedIds((prev) => ({ ...prev, [packId]: !prev[packId] }))
  }

  const togglePackEnabled = async (pack: RegexRulePack) => {
    const nextEnabled = !pack.enabled
    if (pack.source === 'builtin') {
      const prev = snapshot.settings.builtinOverrides[pack.id] ?? {}
      await saveRegexRulesUpdate({
        builtinOverrides: { [pack.id]: { ...prev, enabled: nextEnabled } },
      })
      return
    }
    if (pack.source === 'plugin') {
      const prev = snapshot.settings.pluginOverrides[pack.id] ?? {}
      await saveRegexRulesUpdate({
        pluginOverrides: { [pack.id]: { ...prev, enabled: nextEnabled } },
      })
      return
    }
    await saveRegexRulesUpdate({
      upsertPacks: [{ ...pack, enabled: nextEnabled }],
    })
  }

  const toggleRuleEnabled = async (pack: RegexRulePack, rule: RegexRule) => {
    const nextEnabled = !rule.enabled
    if (pack.source === 'builtin' || pack.source === 'plugin') {
      const map = pack.source === 'builtin'
        ? snapshot.settings.builtinOverrides
        : snapshot.settings.pluginOverrides
      const prev = map[pack.id] ?? {}
      const disabled = new Set(prev.disabledRuleIds ?? [])
      const enabled = new Set(prev.enabledRuleIds ?? [])
      if (nextEnabled) {
        disabled.delete(rule.id)
        enabled.add(rule.id)
      } else {
        enabled.delete(rule.id)
        disabled.add(rule.id)
      }
      const nextOverride = {
        ...prev,
        disabledRuleIds: [...disabled],
        enabledRuleIds: [...enabled],
      }
      await saveRegexRulesUpdate(
        pack.source === 'builtin'
          ? { builtinOverrides: { [pack.id]: nextOverride } }
          : { pluginOverrides: { [pack.id]: nextOverride } },
      )
      return
    }

    const updatedPack: RegexRulePack = {
      ...pack,
      rules: pack.rules.map((item) => (item.id === rule.id ? { ...item, enabled: nextEnabled } : item)),
    }
    await saveRegexRulesUpdate({ upsertPacks: [updatedPack] })
  }

  const moveRule = async (pack: RegexRulePack, index: number, delta: -1 | 1) => {
    const targetIndex = index + delta
    if (targetIndex < 0 || targetIndex >= pack.rules.length) return
    const nextRules = [...pack.rules]
    const [moved] = nextRules.splice(index, 1)
    nextRules.splice(targetIndex, 0, moved!)
    await saveRegexRulesUpdate({ upsertPacks: [{ ...pack, rules: nextRules }] })
  }

  const deletePack = async (pack: RegexRulePack) => {
    const confirmed = await ui.confirm({
      title: uiText('删除正则规则组'),
      body: uiText('删除「{{name}}」及其全部 {{count}} 条规则？此操作不可撤销。', {
        name: pack.name,
        count: pack.rules.length,
      }),
      label: uiText('删除'),
    })
    if (!confirmed) return
    await saveRegexRulesUpdate({ removePackIds: [pack.id] })
    ui.notify(uiText('已删除规则组「{{name}}」', { name: pack.name }))
  }

  const deleteRule = async (pack: RegexRulePack, rule: RegexRule) => {
    const confirmed = await ui.confirm({
      title: uiText('删除正则规则'),
      body: uiText('确认从「{{pack}}」移除规则「{{rule}}」？', { pack: pack.name, rule: rule.name }),
      label: uiText('删除'),
    })
    if (!confirmed) return
    await saveRegexRulesUpdate({
      upsertPacks: [{ ...pack, rules: pack.rules.filter((item) => item.id !== rule.id) }],
    })
  }

  const clonePackAsCustom = async (pack: RegexRulePack) => {
    const stamp = Date.now().toString(36)
    const clonedId = `copy-${stamp}`
    const clonedPack: RegexRulePack = {
      id: clonedId,
      name: `${pack.name}（副本）`,
      ...(pack.description ? { description: pack.description } : {}),
      enabled: pack.enabled,
      source: 'user',
      scope: pack.scope,
      rules: pack.rules.map((rule, index) => ({
        ...rule,
        id: `${clonedId}-r${index + 1}`,
      })),
    }
    await saveRegexRulesUpdate({ upsertPacks: [clonedPack] })
    if (filter !== 'all' && filter !== 'user') setFilter('user')
    setExpandedIds((prev) => ({ ...prev, [clonedId]: true }))
    ui.notify(uiText('已复制为自定义规则组「{{name}}」', { name: clonedPack.name }))
  }

  const handleSavePackDraft = async () => {
    if (!packDraft || !packDraft.name.trim()) return
    const existing = snapshot.settings.packs.find((item) => item.id === packDraft.id)
    const nextPack: RegexRulePack = {
      id: packDraft.id,
      name: packDraft.name.trim(),
      ...(packDraft.description.trim() ? { description: packDraft.description.trim() } : {}),
      enabled: existing?.enabled ?? true,
      source: 'user',
      scope: packDraft.scope,
      rules: existing?.rules ?? [],
    }
    await saveRegexRulesUpdate({ upsertPacks: [nextPack] })
    setExpandedIds((prev) => ({ ...prev, [nextPack.id]: true }))
    setPackDraft(null)
    ui.notify(uiText(packDraft.isNew ? '已创建规则组' : '已更新规则组'))
  }

  const handleSaveOverrideScope = async () => {
    if (!overrideScopeDraft) return
    const map = overrideScopeDraft.source === 'builtin'
      ? snapshot.settings.builtinOverrides
      : snapshot.settings.pluginOverrides
    const prev = map[overrideScopeDraft.packId] ?? {}
    const nextOverride = { ...prev, scope: overrideScopeDraft.scope }
    await saveRegexRulesUpdate(
      overrideScopeDraft.source === 'builtin'
        ? { builtinOverrides: { [overrideScopeDraft.packId]: nextOverride } }
        : { pluginOverrides: { [overrideScopeDraft.packId]: nextOverride } },
    )
    setOverrideScopeDraft(null)
    ui.notify(uiText('已更新适用范围'))
  }

  const handleResetOverrideScope = async () => {
    if (!overrideScopeDraft) return
    const map = overrideScopeDraft.source === 'builtin'
      ? snapshot.settings.builtinOverrides
      : snapshot.settings.pluginOverrides
    const prev = map[overrideScopeDraft.packId] ?? {}
    const nextOverride = { ...prev, scope: null }
    await saveRegexRulesUpdate(
      overrideScopeDraft.source === 'builtin'
        ? { builtinOverrides: { [overrideScopeDraft.packId]: nextOverride } }
        : { pluginOverrides: { [overrideScopeDraft.packId]: nextOverride } },
    )
    setOverrideScopeDraft(null)
    ui.notify(uiText('已恢复默认适用范围'))
  }

  const ruleValidation = useMemo(() => {
    if (!ruleDraft) return null
    if (!ruleDraft.name.trim()) return { ok: false as const, message: uiText('请填写规则名称。') }
    if (ruleDraft.stages.length === 0) return { ok: false as const, message: uiText('请至少选择一个生效时机。') }
    if (
      ruleDraft.actionType === 'vault'
      && !ruleDraft.stages.some((stage) => VAULT_CAPABLE_STAGES.includes(stage))
    ) {
      return {
        ok: false as const,
        message: uiText('双向脱敏保管箱需至少勾选「发送消息时」「读取文件与工具时」或「发往模型前」之一。'),
      }
    }
    const candidate = draftToRule(ruleDraft)
    const compiled = compileRulePattern(candidate)
    if (!compiled.ok) return { ok: false as const, message: compiled.message }
    return { ok: true as const, message: '' }
  }, [ruleDraft, uiText])

  // Embedded single-rule instant preview inside Rule Editor Modal
  const ruleInlinePreview = useMemo(() => {
    if (!ruleDraft || !ruleTestText || !ruleValidation?.ok) return null
    const candidate = draftToRule(ruleDraft)
    const testStage = candidate.stages[0] ?? 'display'
    const tempPack: RegexRulePack = {
      id: '__inline_preview__',
      name: 'preview',
      enabled: true,
      source: 'user',
      scope: { tier: 'global' },
      rules: [{ ...candidate, enabled: true, scope: undefined }],
    }
    const vault = new RegexSessionVault()
    const evalResult = evaluateRegexPipeline({
      text: ruleTestText,
      stage: testStage,
      packs: [tempPack],
      context: { isRemoteProvider: true, sceneIds: ['chat'] },
      vault,
      collectMatches: true,
    })
    return {
      evalResult,
      vaultEntries: vault.rawEntriesForLocalUiOnly(),
      rehydrated: vault.size > 0 ? vault.rehydrateText(evalResult.text).text : evalResult.text,
    }
  }, [ruleDraft, ruleTestText, ruleValidation])

  const handleSaveRuleDraft = async () => {
    if (!ruleDraft || !ruleValidation?.ok) return
    const targetPack = snapshot.settings.packs.find((item) => item.id === ruleDraft.packId)
    if (!targetPack) return
    const nextRule = draftToRule(ruleDraft)
    const nextRules = ruleDraft.isNew
      ? [...targetPack.rules, nextRule]
      : targetPack.rules.map((item) => (item.id === nextRule.id ? nextRule : item))
    await saveRegexRulesUpdate({ upsertPacks: [{ ...targetPack, rules: nextRules }] })
    setRuleDraft(null)
    setRuleTestText('')
    ui.notify(uiText(ruleDraft.isNew ? '已添加规则' : '已保存规则'))
  }

  const handleImportJsonText = async (rawText: string) => {
    const result = await importRegexRulesFromJson(rawText)
    if (!result.ok) {
      ui.notify(result.error, 'error')
      return
    }
    const formatLabel = result.format === 'sillytavern' ? 'SillyTavern 脚本' : 'HBS 规则包'
    ui.notify(
      uiText('已导入 {{format}}：{{packs}} 个规则组，共 {{rules}} 条规则', {
        format: formatLabel,
        packs: result.importedPackCount,
        rules: result.importedRuleCount,
      }),
    )
    const lastImported = result.settings.packs[result.settings.packs.length - 1]
    if (lastImported) {
      setExpandedIds((prev) => ({ ...prev, [lastImported.id]: true }))
    }
  }

  const handleImportFile = (file: File) => {
    void file.text().then(handleImportJsonText)
  }

  const handleExport = async (packIds?: readonly string[]) => {
    const json = await exportRegexRulesToJson(packIds)
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = packIds?.length === 1 ? `hbs-regex-${packIds[0]}.json` : 'hbs-regex-rules.json'
    anchor.click()
    URL.revokeObjectURL(url)
  }

  // On-demand full-pipeline sandbox evaluation (only computed when modal is open & text is non-empty)
  const sandboxResult = useMemo(() => {
    if (!sandboxOpen || !sandboxText.trim()) return null
    const vault = new RegexSessionVault()
    const evalResult = evaluateRegexPipeline({
      text: sandboxText,
      stage: sandboxStage,
      packs: effectivePacks,
      context: {
        sceneIds: sandboxScene ? [sandboxScene] : ['chat'],
        workspacePath: sandboxWorkspace.trim() || null,
        filePath: sandboxFilePath.trim() || null,
        isRemoteProvider: sandboxRemote,
      },
      vault,
      collectMatches: true,
    })

    let streamingRehydrated = evalResult.text
    if (vault.size > 0) {
      const rehydrator = createStreamingVaultRehydrator(vault)
      let out = ''
      for (let i = 0; i < evalResult.text.length; i += 3) {
        out += rehydrator.push(evalResult.text.slice(i, i + 3))
      }
      out += rehydrator.flush()
      streamingRehydrated = out
    }

    return {
      evalResult,
      vaultEntries: vault.rawEntriesForLocalUiOnly(),
      streamingRehydrated,
    }
  }, [effectivePacks, sandboxFilePath, sandboxOpen, sandboxRemote, sandboxScene, sandboxStage, sandboxText, sandboxWorkspace])

  const renderPackRow = (pack: RegexRulePack) => {
    const expanded = Boolean(expandedIds[pack.id])
    const enabledCount = pack.rules.filter((rule) => rule.enabled).length
    const hasScopeOverride = pack.source === 'builtin'
      ? Boolean(snapshot.settings.builtinOverrides[pack.id]?.scope)
      : pack.source === 'plugin'
        ? Boolean(snapshot.settings.pluginOverrides[pack.id]?.scope)
        : false

    return (
      <div key={pack.id} className="hbs-regex-pack-item" aria-label={pack.name}>
        <div className="hbs-regex-pack-header" data-expanded={expanded}>
          <button
            type="button"
            className="hbs-regex-pack-toggle"
            aria-expanded={expanded}
            onClick={() => toggleExpand(pack.id)}
          >
            <span className="hbs-regex-pack-chevron" aria-hidden="true">
              {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
            <div className="hbs-regex-pack-title-col">
              <div className="hbs-regex-pack-title-row">
                <span className="hbs-regex-pack-name">{uiText(pack.name)}</span>
                {pack.source === 'plugin' && (pack.pluginName || pack.pluginId) && (
                  <span className="hbs-regex-tag">{pack.pluginName ?? pack.pluginId}</span>
                )}
                <span
                  className={hasScopeOverride ? 'hbs-regex-tag hbs-regex-tag--accent' : 'hbs-regex-tag'}
                  title={hasScopeOverride ? uiText('已自定义覆盖此预设的适用范围') : undefined}
                >
                  {summarizeScope(pack.scope, uiText)}
                </span>
                <span className="hbs-regex-count-pill">
                  {enabledCount}/{pack.rules.length}
                </span>
              </div>
              {pack.description && (
                <span className="hbs-regex-pack-desc" title={uiText(pack.description)}>
                  {uiText(pack.description)}
                </span>
              )}
            </div>
          </button>

          <div className="hbs-regex-pack-controls">
            {pack.source === 'user' ? (
              <>
                <button
                  type="button"
                  className="hbs-regex-btn hbs-regex-btn--ghost"
                  aria-label={uiText('添加规则')}
                  onClick={() => {
                    setExpandedIds((prev) => ({ ...prev, [pack.id]: true }))
                    openRuleEditor(createEmptyRuleDraft(pack.id))
                  }}
                >
                  <Plus size={12} aria-hidden="true" />
                  {uiText('添加规则')}
                </button>
                <button
                  type="button"
                  className="hbs-regex-icon-btn"
                  aria-label={uiText('编辑规则组范围')}
                  data-hbs-tooltip={uiText('编辑名称与适用范围')}
                  onClick={() => setPackDraft({
                    isNew: false,
                    id: pack.id,
                    name: pack.name,
                    description: pack.description ?? '',
                    scope: pack.scope,
                  })}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hbs-regex-icon-btn"
                  aria-label={uiText('导出规则组')}
                  data-hbs-tooltip={uiText('导出本规则组')}
                  onClick={() => { void handleExport([pack.id]) }}
                >
                  <Download size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hbs-regex-icon-btn hbs-regex-btn--danger"
                  aria-label={uiText('删除规则组')}
                  data-hbs-tooltip={uiText('删除规则组')}
                  onClick={() => { void deletePack(pack) }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="hbs-regex-icon-btn"
                  aria-label={uiText('调整规则组范围 {{name}}', { name: pack.name })}
                  data-hbs-tooltip={uiText('调整生效工作区或适用范围')}
                  onClick={() => setOverrideScopeDraft({
                    packId: pack.id,
                    packName: pack.name,
                    source: pack.source === 'builtin' ? 'builtin' : 'plugin',
                    scope: pack.scope,
                    hasExistingOverride: hasScopeOverride,
                  })}
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hbs-regex-icon-btn"
                  aria-label={uiText('复制为自定义规则组 {{name}}', { name: pack.name })}
                  data-hbs-tooltip={uiText('复制为自定义规则组以自由修改')}
                  disabled={snapshot.busy}
                  onClick={() => { void clonePackAsCustom(pack) }}
                >
                  <Copy size={14} aria-hidden="true" />
                </button>
              </>
            )}
            <button
              type="button"
              role="switch"
              className="hbs-regex-switch"
              aria-checked={pack.enabled}
              aria-label={uiText('启用规则组 {{name}}', { name: pack.name })}
              disabled={snapshot.busy}
              onClick={() => { void togglePackEnabled(pack) }}
            >
              <span />
            </button>
          </div>
        </div>

        {expanded && (
          <div className="hbs-regex-rule-list">
            {pack.rules.length === 0 ? (
              <div className="hbs-regex-empty">
                {uiText('该规则组还没有规则，点击「添加规则」创建第一条。')}
              </div>
            ) : (
              pack.rules.map((rule, index) => (
                <article
                  key={rule.id}
                  className="hbs-regex-rule-row"
                  data-disabled={!pack.enabled || !rule.enabled}
                >
                  <div className="hbs-regex-rule-main">
                    <div className="hbs-regex-rule-head">
                      <span className="hbs-regex-rule-name">{uiText(rule.name)}</span>
                      {rule.action.type === 'vault' && (
                        <span className="hbs-regex-tag hbs-regex-tag--success">
                          <Shield size={11} aria-hidden="true" />
                          {uiText('双向脱敏')} · ⟦{rule.action.category}#1⟧
                        </span>
                      )}
                      {rule.action.type === 'hook' && (
                        <span
                          className={
                            rule.action.effect === 'block'
                              ? 'hbs-regex-tag hbs-regex-tag--danger'
                              : 'hbs-regex-tag hbs-regex-tag--warning'
                          }
                        >
                          {uiText(rule.action.effect === 'block' ? '拦截阻断' : '注入提示')}
                        </span>
                      )}
                      {rule.action.type === 'replace' && (
                        <span className="hbs-regex-tag">{uiText('文本替换')}</span>
                      )}
                      {rule.skipCodeBlocks && (
                        <span className="hbs-regex-tag">{uiText('跳过代码块')}</span>
                      )}
                      {rule.scope && (
                        <span className="hbs-regex-tag hbs-regex-tag--accent">
                          {summarizeScope(rule.scope, uiText)}
                        </span>
                      )}
                    </div>

                    <code
                      className="hbs-regex-code"
                      title={rule.matchMode === 'dictionary' ? (rule.dictionary ?? []).join(', ') : `/${rule.pattern}/${rule.flags ?? 'gu'}`}
                    >
                      {rule.matchMode === 'dictionary'
                        ? `${uiText('词表')} [${(rule.dictionary ?? []).slice(0, 4).join(' / ')}${(rule.dictionary?.length ?? 0) > 4 ? '…' : ''}]`
                        : `/${rule.pattern}/${rule.flags ?? 'gu'}`}
                    </code>

                    <div className="hbs-regex-rule-meta">
                      {rule.stages.map((stage) => (
                        <span key={stage} className="hbs-regex-tag" title={uiText(STAGE_TOOLTIPS[stage])}>
                          {uiText(STAGE_LABELS[stage])}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="hbs-regex-rule-actions">
                    {pack.source === 'user' ? (
                      <>
                        <button
                          type="button"
                          className="hbs-regex-icon-btn"
                          aria-label={uiText('上移规则')}
                          data-hbs-tooltip={uiText('上移')}
                          disabled={index === 0 || snapshot.busy}
                          onClick={() => { void moveRule(pack, index, -1) }}
                        >
                          <ArrowUp size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="hbs-regex-icon-btn"
                          aria-label={uiText('下移规则')}
                          data-hbs-tooltip={uiText('下移')}
                          disabled={index === pack.rules.length - 1 || snapshot.busy}
                          onClick={() => { void moveRule(pack, index, 1) }}
                        >
                          <ArrowDown size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="hbs-regex-icon-btn"
                          aria-label={uiText('编辑规则')}
                          data-hbs-tooltip={uiText('编辑规则')}
                          onClick={() => openRuleEditor(ruleToDraft(pack.id, rule))}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="hbs-regex-icon-btn hbs-regex-btn--danger"
                          aria-label={uiText('删除规则')}
                          data-hbs-tooltip={uiText('删除规则')}
                          onClick={() => { void deleteRule(pack, rule) }}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="hbs-regex-icon-btn"
                        aria-label={uiText('试运行规则 {{name}}', { name: rule.name })}
                        data-hbs-tooltip={uiText('在试运行弹窗中验证此阶段')}
                        onClick={() => openSandbox(rule.stages[0])}
                      >
                        <FlaskConical size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      className="hbs-regex-switch"
                      aria-checked={rule.enabled}
                      aria-label={uiText('启用规则 {{name}}', { name: rule.name })}
                      disabled={snapshot.busy}
                      onClick={() => { void toggleRuleEnabled(pack, rule) }}
                    >
                      <span />
                    </button>
                  </div>
                </article>
              ))
            )}
          </div>
        )}
      </div>
    )
  }

  const openNewPackModal = () => setPackDraft({
    isNew: true,
    id: `pack-${Date.now().toString(36)}`,
    name: '',
    description: '',
    scope: { tier: 'global' },
  })

  const activeRuleCount = effectivePacks.reduce(
    (sum, pack) => sum + (pack.enabled ? pack.rules.filter((rule) => rule.enabled).length : 0),
    0,
  )

  return (
    <div
      className="hbs-regex-shell"
      onDragOver={(event) => {
        if (modalOpen || !hasDroppedFiles(event.dataTransfer)) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setDropActive(true)
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setDropActive(false)
        }
      }}
      onDrop={(event) => {
        setDropActive(false)
        if (modalOpen) return
        const file = event.dataTransfer?.files?.[0]
        if (!file || !file.name.toLowerCase().endsWith('.json')) return
        event.preventDefault()
        event.stopPropagation()
        handleImportFile(file)
      }}
    >
      {dropActive && (
        <div className="hbs-regex-dropzone" aria-hidden="true">
          {uiText('松开导入 HBS 规则包或 SillyTavern 正则脚本 (.json)')}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) handleImportFile(file)
        }}
      />

      {/* Native HBS Settings topbar: clean title only */}
      <header className="hbs-regex-topbar">
        <div className="hbs-regex-topbar-title">
          <h2>{uiText('正则规则')}</h2>
          {!snapshot.backendConnected && (
            <span className="hbs-regex-mode-badge" title={uiText('当前保存在本地预览存储；连接宿主后自动同步全局配置。')}>
              {uiText('本地存储')}
            </span>
          )}
        </div>
      </header>

      <div className="hbs-regex-body">
        <div className="hbs-regex-toolbar">
          <div className="hbs-regex-segmented" role="group" aria-label={uiText('规则来源筛选')}>
            {([
              ['all', '全部'],
              ['user', '自定义'],
              ['builtin', '内置预设'],
              ['plugin', '扩展贡献'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {uiText(label)}
              </button>
            ))}
          </div>

          <div className="hbs-regex-toolbar-actions">
            <button
              type="button"
              className="hbs-regex-btn"
              aria-label={uiText('试运行')}
              data-hbs-tooltip={uiText('打开全链路试运行窗口验证已启用规则')}
              onClick={() => openSandbox()}
            >
              <FlaskConical size={13} aria-hidden="true" />
              {uiText('试运行')}
            </button>
            <button
              type="button"
              className="hbs-regex-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />
              {uiText('导入 JSON')}
            </button>
            <button
              type="button"
              className="hbs-regex-btn"
              disabled={snapshot.settings.packs.length === 0}
              onClick={() => { void handleExport() }}
            >
              <Download size={13} aria-hidden="true" />
              {uiText('导出')}
            </button>
            <button
              type="button"
              className="hbs-regex-btn hbs-regex-btn--primary"
              onClick={openNewPackModal}
            >
              <Plus size={13} aria-hidden="true" />
              {uiText('新建规则组')}
            </button>
          </div>
        </div>

        {snapshot.error && (
          <div className="hbs-regex-alert hbs-regex-alert--error" role="alert">
            {snapshot.error}
          </div>
        )}

        {snapshot.settings.diagnostics.length > 0 && (
          <div className="hbs-regex-alert" role="status">
            <strong>{uiText('部分规则项因校验未通过已隔离跳过：')}</strong>
            {snapshot.settings.diagnostics.map((item, idx) => (
              <span key={`${item.path}-${idx}`}>{item.path}: {item.message}</span>
            ))}
          </div>
        )}

        {/* Custom User Packs Group */}
        {(filter === 'all' || filter === 'user') && (
          <section className="hbs-regex-group" aria-label={uiText('自定义规则组')}>
            <div className="hbs-regex-group-head">
              <span className="hbs-regex-group-title">{uiText('自定义规则组')}</span>
              <span className="hbs-regex-group-count">
                {filter === 'all'
                  ? uiText('当前共 {{active}} 条规则生效', { active: activeRuleCount })
                  : uiText('{{count}} 组', { count: userPacks.length })}
              </span>
            </div>
            <div className="hbs-regex-list">
              {userPacks.length === 0 ? (
                <div className="hbs-regex-empty-row">
                  <span>{uiText('尚未创建自定义规则组，可新建空白组、拖入 JSON 或从下方预设复制。')}</span>
                  <button type="button" className="hbs-regex-btn hbs-regex-btn--subtle" onClick={openNewPackModal}>
                    <Plus size={12} aria-hidden="true" />
                    {uiText('创建规则组')}
                  </button>
                </div>
              ) : (
                userPacks.map(renderPackRow)
              )}
            </div>
          </section>
        )}

        {/* Builtin Presets Group */}
        {(filter === 'all' || filter === 'builtin') && (
          <section className="hbs-regex-group" aria-label={uiText('内置预设')}>
            <div className="hbs-regex-group-head">
              <span className="hbs-regex-group-title">{uiText('内置预设')}</span>
              <span className="hbs-regex-group-count">
                {uiText('{{count}} 组', { count: builtinPacks.length })}
              </span>
            </div>
            <div className="hbs-regex-list">
              {builtinPacks.map(renderPackRow)}
            </div>
          </section>
        )}

        {/* Plugin Contributed Packs Group */}
        {(filter === 'plugin' || (filter === 'all' && pluginPacks.length > 0)) && (
          <section className="hbs-regex-group" aria-label={uiText('扩展贡献')}>
            <div className="hbs-regex-group-head">
              <span className="hbs-regex-group-title">{uiText('扩展贡献')}</span>
              <span className="hbs-regex-group-count">
                {uiText('{{count}} 组', { count: pluginPacks.length })}
              </span>
            </div>
            <div className="hbs-regex-list">
              {pluginPacks.length === 0 ? (
                <div className="hbs-regex-empty">
                  {uiText('当前已启用的扩展未声明正则规则组。')}
                </div>
              ) : (
                pluginPacks.map(renderPackRow)
              )}
            </div>
          </section>
        )}
      </div>

      {/* Pack Editor Modal (User Pack Create / Edit) */}
      {packDraft && (
        <div
          className="hbs-regex-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={uiText(packDraft.isNew ? '新建规则组' : '编辑规则组')}
          onClick={(event) => { if (event.target === event.currentTarget) setPackDraft(null) }}
        >
          <div className="hbs-regex-modal">
            <div className="hbs-regex-modal-header">
              <h3>{uiText(packDraft.isNew ? '新建规则组' : '编辑规则组')}</h3>
              <button
                type="button"
                className="hbs-regex-icon-btn"
                aria-label={uiText('关闭')}
                onClick={() => setPackDraft(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="hbs-regex-modal-body">
              <div className="hbs-regex-field">
                <label className="hbs-regex-label">{uiText('规则组名称')}</label>
                <input
                  className="hbs-regex-input"
                  value={packDraft.name}
                  placeholder={uiText('例如：政务公文脱敏组 / 网文阅读净化')}
                  onChange={(event) => setPackDraft({ ...packDraft, name: event.currentTarget.value })}
                />
              </div>
              <div className="hbs-regex-field">
                <label className="hbs-regex-label">{uiText('说明（可选）')}</label>
                <input
                  className="hbs-regex-input"
                  value={packDraft.description}
                  onChange={(event) => setPackDraft({ ...packDraft, description: event.currentTarget.value })}
                />
              </div>
              <ScopeEditorFields
                scope={packDraft.scope}
                onChange={(scope) => setPackDraft({ ...packDraft, scope })}
                workspaces={workspaces}
                extensionScenes={extensionScenes}
              />
            </div>
            <div className="hbs-regex-modal-footer">
              <div className="hbs-regex-modal-footer-end">
                <button type="button" className="hbs-regex-btn" onClick={() => setPackDraft(null)}>
                  {uiText('取消')}
                </button>
                <button
                  type="button"
                  className="hbs-regex-btn hbs-regex-btn--primary"
                  disabled={!packDraft.name.trim() || snapshot.busy}
                  onClick={() => { void handleSavePackDraft() }}
                >
                  {uiText('保存规则组')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Builtin / Plugin Scope Override Modal */}
      {overrideScopeDraft && (
        <div
          className="hbs-regex-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={uiText('调整适用范围 · {{name}}', { name: overrideScopeDraft.packName })}
          onClick={(event) => { if (event.target === event.currentTarget) setOverrideScopeDraft(null) }}
        >
          <div className="hbs-regex-modal">
            <div className="hbs-regex-modal-header">
              <h3>{uiText('调整适用范围 · {{name}}', { name: overrideScopeDraft.packName })}</h3>
              <button
                type="button"
                className="hbs-regex-icon-btn"
                aria-label={uiText('关闭')}
                onClick={() => setOverrideScopeDraft(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="hbs-regex-modal-body">
              <span className="hbs-regex-field-hint">
                {uiText('可将此预设限定在特定工作区、文件类型或会话场景下生效，无需修改内置规则正文。')}
              </span>
              <ScopeEditorFields
                scope={overrideScopeDraft.scope}
                onChange={(scope) => setOverrideScopeDraft({ ...overrideScopeDraft, scope })}
                workspaces={workspaces}
                extensionScenes={extensionScenes}
              />
            </div>
            <div className="hbs-regex-modal-footer">
              {overrideScopeDraft.hasExistingOverride && (
                <button
                  type="button"
                  className="hbs-regex-btn hbs-regex-btn--ghost"
                  disabled={snapshot.busy}
                  onClick={() => { void handleResetOverrideScope() }}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  {uiText('恢复默认范围')}
                </button>
              )}
              <div className="hbs-regex-modal-footer-end">
                <button type="button" className="hbs-regex-btn" onClick={() => setOverrideScopeDraft(null)}>
                  {uiText('取消')}
                </button>
                <button
                  type="button"
                  className="hbs-regex-btn hbs-regex-btn--primary"
                  disabled={snapshot.busy}
                  onClick={() => { void handleSaveOverrideScope() }}
                >
                  {uiText('保存适用范围')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Rule Editor Modal (with Quick Templates + Embedded Instant Tester) */}
      {ruleDraft && (
        <div
          className="hbs-regex-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={uiText(ruleDraft.isNew ? '添加正则规则' : '编辑正则规则')}
          onClick={(event) => { if (event.target === event.currentTarget) setRuleDraft(null) }}
        >
          <div className="hbs-regex-modal">
            <div className="hbs-regex-modal-header">
              <h3>{uiText(ruleDraft.isNew ? '添加正则规则' : '编辑正则规则')}</h3>
              <button
                type="button"
                className="hbs-regex-icon-btn"
                aria-label={uiText('关闭')}
                onClick={() => setRuleDraft(null)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="hbs-regex-modal-body">
              {ruleDraft.isNew && (
                <div className="hbs-regex-preset-bar">
                  <span className="hbs-regex-label">{uiText('快速场景预设')}</span>
                  <div className="hbs-regex-chips">
                    {QUICK_RULE_TEMPLATES.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="hbs-regex-chip"
                        onClick={() => setRuleDraft((prev) => (prev ? preset.apply(prev) : prev))}
                      >
                        {uiText(preset.label)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="hbs-regex-field">
                <label className="hbs-regex-label">{uiText('规则名称')}</label>
                <input
                  className="hbs-regex-input"
                  value={ruleDraft.name}
                  placeholder={uiText('例如：脱敏干系人姓名 / 清理水印')}
                  onChange={(event) => setRuleDraft({ ...ruleDraft, name: event.currentTarget.value })}
                />
              </div>

              <div className="hbs-regex-field">
                <span className="hbs-regex-label">{uiText('匹配方式')}</span>
                <div className="hbs-regex-segmented" role="group" aria-label={uiText('匹配方式')}>
                  <button
                    type="button"
                    aria-pressed={ruleDraft.matchMode === 'regex'}
                    onClick={() => setRuleDraft({ ...ruleDraft, matchMode: 'regex' })}
                  >
                    {uiText('正则表达式')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={ruleDraft.matchMode === 'dictionary'}
                    onClick={() => setRuleDraft({ ...ruleDraft, matchMode: 'dictionary' })}
                  >
                    {uiText('精确词表（免写正则）')}
                  </button>
                </div>
              </div>

              {ruleDraft.matchMode === 'regex' ? (
                <div className="hbs-regex-field-row">
                  <div className="hbs-regex-field">
                    <label className="hbs-regex-label">{uiText('正则表达式（支持 /expr/flags）')}</label>
                    <input
                      className="hbs-regex-input hbs-regex-input--mono"
                      value={ruleDraft.pattern}
                      placeholder="1[3-9]\\d{9}"
                      onChange={(event) => setRuleDraft({ ...ruleDraft, pattern: event.currentTarget.value })}
                    />
                  </div>
                  <div className="hbs-regex-field">
                    <label className="hbs-regex-label">{uiText('标志位 (Flags)')}</label>
                    <input
                      className="hbs-regex-input hbs-regex-input--mono"
                      value={ruleDraft.flags}
                      placeholder="gu"
                      onChange={(event) => setRuleDraft({ ...ruleDraft, flags: event.currentTarget.value })}
                    />
                  </div>
                </div>
              ) : (
                <div className="hbs-regex-field">
                  <label className="hbs-regex-label">{uiText('敏感词或短语列表（每行或逗号分隔，自动长词优先）')}</label>
                  <textarea
                    className="hbs-regex-textarea"
                    value={ruleDraft.dictionaryText}
                    placeholder={'王建国\n王处长\n清河街道办事处'}
                    onChange={(event) => setRuleDraft({ ...ruleDraft, dictionaryText: event.currentTarget.value })}
                  />
                </div>
              )}

              {ruleValidation && !ruleValidation.ok && (
                <div className="hbs-regex-field-error" role="alert">
                  {ruleValidation.message}
                </div>
              )}

              <div className="hbs-regex-field">
                <span className="hbs-regex-label">{uiText('生效时机（可多选）')}</span>
                <div className="hbs-regex-chips">
                  {REGEX_STAGES.map((stage) => {
                    const active = ruleDraft.stages.includes(stage)
                    return (
                      <button
                        key={stage}
                        type="button"
                        className="hbs-regex-chip"
                        aria-pressed={active}
                        data-hbs-tooltip={uiText(STAGE_TOOLTIPS[stage])} aria-description={uiText(STAGE_TOOLTIPS[stage])}
                        onClick={() => {
                          setRuleDraft((prev) => {
                            if (!prev) return prev
                            const next = prev.stages.includes(stage)
                              ? prev.stages.filter((item) => item !== stage)
                              : [...prev.stages, stage]
                            return { ...prev, stages: next }
                          })
                        }}
                      >
                        {uiText(STAGE_LABELS[stage])}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="hbs-regex-field">
                <span className="hbs-regex-label">{uiText('命中后动作')}</span>
                <div className="hbs-regex-segmented" role="group" aria-label={uiText('命中后动作')}>
                  <button
                    type="button"
                    aria-pressed={ruleDraft.actionType === 'replace'}
                    onClick={() => setRuleDraft({ ...ruleDraft, actionType: 'replace' })}
                  >
                    {uiText('文本替换')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={ruleDraft.actionType === 'vault'}
                    onClick={() => {
                      setRuleDraft((prev) => {
                        if (!prev) return prev
                        const nextStages = prev.stages.some((stage) => VAULT_CAPABLE_STAGES.includes(stage))
                          ? prev.stages
                          : (['prompt_projection', 'tool_read'] as const)
                        return { ...prev, actionType: 'vault', stages: nextStages }
                      })
                    }}
                  >
                    {uiText('双向脱敏保管箱')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={ruleDraft.actionType === 'hook'}
                    onClick={() => {
                      setRuleDraft((prev) => {
                        if (!prev) return prev
                        const nextStages = prev.stages.length === 1 && prev.stages[0] === 'display'
                          ? (['user_input', 'tool_read'] as const)
                          : prev.stages
                        return { ...prev, actionType: 'hook', stages: nextStages }
                      })
                    }}
                  >
                    {uiText('钩子联动')}
                  </button>
                </div>
              </div>

              {ruleDraft.actionType === 'replace' && (
                <div className="hbs-regex-field">
                  <label className="hbs-regex-label">{uiText('替换为（支持 $1 捕获组与 \\n 换行，留空表示删除）')}</label>
                  <input
                    className="hbs-regex-input hbs-regex-input--mono"
                    value={ruleDraft.replacement}
                    onChange={(event) => setRuleDraft({ ...ruleDraft, replacement: event.currentTarget.value })}
                  />
                </div>
              )}

              {ruleDraft.actionType === 'vault' && (
                <>
                  <div className="hbs-regex-field">
                    <label className="hbs-regex-label">
                      {uiText('脱敏实体类别标签（生成令牌示例：⟦{{cat}}#1⟧）', {
                        cat: ruleDraft.vaultCategory.trim() || '实体',
                      })}
                    </label>
                    <input
                      className="hbs-regex-input"
                      value={ruleDraft.vaultCategory}
                      placeholder={uiText('人名 / 身份证号 / 发文字号 / 单位')}
                      onChange={(event) => setRuleDraft({ ...ruleDraft, vaultCategory: event.currentTarget.value })}
                    />
                  </div>
                  <div className="hbs-regex-inline-toggle">
                    <span className="hbs-regex-label">{uiText('仅对远程云端渠道生效（本地模型明文直通）')}</span>
                    <button
                      type="button"
                      role="switch"
                      className="hbs-regex-switch"
                      aria-checked={ruleDraft.vaultRemoteOnly}
                      aria-label={uiText('仅远程云端渠道脱敏')}
                      onClick={() => setRuleDraft({ ...ruleDraft, vaultRemoteOnly: !ruleDraft.vaultRemoteOnly })}
                    >
                      <span />
                    </button>
                  </div>
                </>
              )}

              {ruleDraft.actionType === 'hook' && (
                <>
                  <div className="hbs-regex-segmented" role="group" aria-label={uiText('钩子效果')}>
                    <button
                      type="button"
                      aria-pressed={ruleDraft.hookEffect === 'block'}
                      onClick={() => setRuleDraft({ ...ruleDraft, hookEffect: 'block' })}
                    >
                      {uiText('阻断并提示原因')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={ruleDraft.hookEffect === 'inject_context'}
                      onClick={() => setRuleDraft({ ...ruleDraft, hookEffect: 'inject_context' })}
                    >
                      {uiText('注入补充上下文')}
                    </button>
                  </div>
                  {ruleDraft.hookEffect === 'block' ? (
                    <div className="hbs-regex-field">
                      <label className="hbs-regex-label">{uiText('阻断提示语')}</label>
                      <input
                        className="hbs-regex-input"
                        value={ruleDraft.hookReason}
                        placeholder={uiText('检测到疑似私钥或涉密内容，已拦截发送。')}
                        onChange={(event) => setRuleDraft({ ...ruleDraft, hookReason: event.currentTarget.value })}
                      />
                    </div>
                  ) : (
                    <div className="hbs-regex-field">
                      <label className="hbs-regex-label">{uiText('命中后追加的上下文提示词')}</label>
                      <textarea
                        className="hbs-regex-textarea hbs-regex-textarea--compact"
                        value={ruleDraft.hookAdditionalContext}
                        placeholder={uiText('例如：人物设定、术语表或输出规范要求')}
                        onChange={(event) => setRuleDraft({ ...ruleDraft, hookAdditionalContext: event.currentTarget.value })}
                      />
                    </div>
                  )}
                </>
              )}

              <div className="hbs-regex-inline-toggle">
                <span className="hbs-regex-label">{uiText('自动跳过 Markdown 代码块与行内代码')}</span>
                <button
                  type="button"
                  role="switch"
                  className="hbs-regex-switch"
                  aria-checked={ruleDraft.skipCodeBlocks}
                  aria-label={uiText('跳过代码块')}
                  onClick={() => setRuleDraft({ ...ruleDraft, skipCodeBlocks: !ruleDraft.skipCodeBlocks })}
                >
                  <span />
                </button>
              </div>

              <div className="hbs-regex-inline-toggle">
                <span className="hbs-regex-label">{uiText('单独覆盖本条规则的作用域（默认继承所属规则组）')}</span>
                <button
                  type="button"
                  role="switch"
                  className="hbs-regex-switch"
                  aria-checked={ruleDraft.overrideScope}
                  aria-label={uiText('覆盖规则组作用域')}
                  onClick={() => setRuleDraft({ ...ruleDraft, overrideScope: !ruleDraft.overrideScope })}
                >
                  <span />
                </button>
              </div>

              {ruleDraft.overrideScope && (
                <ScopeEditorFields
                  scope={ruleDraft.scope}
                  onChange={(scope) => setRuleDraft({ ...ruleDraft, scope })}
                  workspaces={workspaces}
                  extensionScenes={extensionScenes}
                />
              )}

              {/* Embedded single-rule instant preview */}
              <div className="hbs-regex-inline-tester">
                <div className="hbs-regex-field-head">
                  <span className="hbs-regex-label">{uiText('即时验证本条规则')}</span>
                  <div className="hbs-regex-toolbar-actions">
                    {ruleInlinePreview && (
                      <span
                        className={
                          ruleInlinePreview.evalResult.matches.length > 0
                            ? 'hbs-regex-tag hbs-regex-tag--accent'
                            : 'hbs-regex-tag'
                        }
                      >
                        {ruleInlinePreview.evalResult.matches.length > 0
                          ? uiText('命中 {{count}} 处', { count: ruleInlinePreview.evalResult.matches.length })
                          : uiText('未命中')}
                      </span>
                    )}
                    <button
                      type="button"
                      className="hbs-regex-btn hbs-regex-btn--subtle"
                      onClick={() => setRuleTestText(buildRuleInlineSample(ruleDraft))}
                    >
                      {uiText('填入示例')}
                    </button>
                  </div>
                </div>
                <textarea
                  data-testid="regex-rule-inline-test-input"
                  className="hbs-regex-textarea hbs-regex-textarea--compact"
                  value={ruleTestText}
                  placeholder={uiText('输入一句测试文本，实时查看本条规则的命中高亮与转换效果…')}
                  onChange={(event) => setRuleTestText(event.currentTarget.value)}
                />
                {ruleInlinePreview && (
                  <div className="hbs-regex-sandbox-grid">
                    <div className="hbs-regex-preview-box hbs-regex-preview-box--compact">
                      {renderHighlightedSource(ruleTestText, ruleInlinePreview.evalResult.matches)}
                    </div>
                    <div
                      className="hbs-regex-preview-box hbs-regex-preview-box--compact"
                      data-testid="regex-rule-inline-test-output"
                    >
                      {ruleInlinePreview.evalResult.blocked
                        ? `${uiText('触发拦截：')}${ruleInlinePreview.evalResult.blockReason ?? ''}`
                        : ruleInlinePreview.evalResult.text}
                    </div>
                  </div>
                )}
                {ruleInlinePreview && ruleInlinePreview.vaultEntries.length > 0 && (
                  <div className="hbs-regex-vault-table">
                    {ruleInlinePreview.vaultEntries.map((entry) => (
                      <span key={entry.token} className="hbs-regex-tag hbs-regex-tag--success">
                        {entry.token} ↔ {entry.original}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="hbs-regex-modal-footer">
              <div className="hbs-regex-modal-footer-end">
                <button type="button" className="hbs-regex-btn" onClick={() => setRuleDraft(null)}>
                  {uiText('取消')}
                </button>
                <button
                  type="button"
                  className="hbs-regex-btn hbs-regex-btn--primary"
                  disabled={!ruleValidation?.ok || snapshot.busy}
                  onClick={() => { void handleSaveRuleDraft() }}
                >
                  {uiText('保存规则')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* On-Demand Full-Pipeline Sandbox Modal */}
      {sandboxOpen && (
        <div
          className="hbs-regex-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={uiText('全链路试运行')}
          onClick={(event) => { if (event.target === event.currentTarget) setSandboxOpen(false) }}
        >
          <div className="hbs-regex-modal hbs-regex-modal--wide">
            <div className="hbs-regex-modal-header">
              <h3>{uiText('全链路试运行')}</h3>
              <button
                type="button"
                className="hbs-regex-icon-btn"
                aria-label={uiText('关闭')}
                onClick={() => setSandboxOpen(false)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>

            <div className="hbs-regex-modal-body">
              <div className="hbs-regex-field">
                <span className="hbs-regex-label">{uiText('验证时机')}</span>
                <div className="hbs-regex-segmented" role="group" aria-label={uiText('验证时机')}>
                  {REGEX_STAGES.map((stage) => (
                    <button
                      key={stage}
                      type="button"
                      aria-pressed={sandboxStage === stage}
                      data-hbs-tooltip={uiText(STAGE_TOOLTIPS[stage])} aria-description={uiText(STAGE_TOOLTIPS[stage])}
                      onClick={() => setSandboxStage(stage)}
                    >
                      {uiText(STAGE_LABELS[stage])}
                    </button>
                  ))}
                </div>
              </div>

              <div className="hbs-regex-field-row">
                <div className="hbs-regex-field">
                  <label className="hbs-regex-label">{uiText('工作区')}</label>
                  <ThemedSelect
                    aria-label={uiText('试运行工作区')}
                    className="hbs-regex-select"
                    value={sandboxWorkspace}
                    onChange={(event) => setSandboxWorkspace(event.currentTarget.value)}
                  >
                    <option value="">{uiText('未指定工作区')}</option>
                    {workspaces.map((ws) => (
                      <option key={ws.id} value={ws.path}>
                        {ws.name} ({ws.path})
                      </option>
                    ))}
                  </ThemedSelect>
                </div>

                <div className="hbs-regex-field">
                  <label className="hbs-regex-label">{uiText('会话场景')}</label>
                  <ThemedSelect
                    aria-label={uiText('试运行场景')}
                    className="hbs-regex-select"
                    value={sandboxScene}
                    onChange={(event) => setSandboxScene(event.currentTarget.value)}
                  >
                    {[...SCENE_PRESETS, ...extensionScenes].map((scene) => (
                      <option key={scene.id} value={scene.id}>
                        {uiText(scene.label)}
                      </option>
                    ))}
                  </ThemedSelect>
                </div>

                <div className="hbs-regex-field">
                  <label className="hbs-regex-label">{uiText('文件名（可选）')}</label>
                  <input
                    aria-label={uiText('试运行文件名')}
                    className="hbs-regex-input hbs-regex-input--mono"
                    value={sandboxFilePath}
                    placeholder={uiText('通知.docx')}
                    onChange={(event) => setSandboxFilePath(event.currentTarget.value)}
                  />
                </div>
              </div>

              <div className="hbs-regex-inline-toggle">
                <span className="hbs-regex-label">{uiText('远程云端渠道（关闭则按本地模型直通试算）')}</span>
                <button
                  type="button"
                  role="switch"
                  className="hbs-regex-switch"
                  aria-checked={sandboxRemote}
                  aria-label={uiText('模拟远程云端渠道')}
                  onClick={() => setSandboxRemote((prev) => !prev)}
                >
                  <span />
                </button>
              </div>

              <div className="hbs-regex-field">
                <div className="hbs-regex-field-head">
                  <label className="hbs-regex-label">{uiText('测试文本')}</label>
                  <div className="hbs-regex-chips">
                    {SANDBOX_SAMPLE_PRESETS.map((sample) => (
                      <button
                        key={sample.id}
                        type="button"
                        className="hbs-regex-btn hbs-regex-btn--subtle"
                        onClick={() => {
                          setSandboxStage(sample.stage)
                          setSandboxText(sample.text)
                        }}
                      >
                        {uiText(sample.label)}
                      </button>
                    ))}
                    {sandboxText && (
                      <button
                        type="button"
                        className="hbs-regex-btn hbs-regex-btn--subtle"
                        onClick={() => setSandboxText('')}
                      >
                        {uiText('清空')}
                      </button>
                    )}
                  </div>
                </div>
                <textarea
                  data-testid="regex-sandbox-input"
                  className="hbs-regex-textarea hbs-regex-textarea--mono"
                  value={sandboxText}
                  placeholder={uiText('粘贴或输入待测文本，或点击上方示例快速验证当前已启用的规则链…')}
                  onChange={(event) => setSandboxText(event.currentTarget.value)}
                />
              </div>

              {!sandboxResult ? (
                <div className="hbs-regex-sandbox-empty">
                  {uiText('输入文本或点选上方示例后，将实时展示命中高亮、云端视角与流式脱敏还原效果。')}
                </div>
              ) : (
                <>
                  {sandboxResult.evalResult.appliedRuleIds.length > 0 && (
                    <div className="hbs-regex-vault-table">
                      <span className="hbs-regex-field-hint">{uiText('已触发规则：')}</span>
                      {sandboxResult.evalResult.appliedRuleIds.map((id) => (
                        <span key={id} className="hbs-regex-tag hbs-regex-tag--accent">
                          {ruleNameById.get(id) ?? id}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="hbs-regex-sandbox-grid">
                    <div className="hbs-regex-field">
                      <span className="hbs-regex-label">
                        {uiText('命中高亮（{{count}} 处）', { count: sandboxResult.evalResult.matches.length })}
                      </span>
                      <div className="hbs-regex-preview-box" data-testid="regex-sandbox-highlights">
                        {renderHighlightedSource(sandboxText, sandboxResult.evalResult.matches)}
                      </div>
                    </div>

                    <div className="hbs-regex-field">
                      <span className="hbs-regex-label">
                        {uiText(sandboxResult.vaultEntries.length > 0 ? '处理后结果 / 云端视角' : '处理后结果')}
                      </span>
                      <div className="hbs-regex-preview-box" data-testid="regex-sandbox-output">
                        {sandboxResult.evalResult.text}
                      </div>
                    </div>
                  </div>

                  {sandboxResult.evalResult.blocked && (
                    <div className="hbs-regex-alert hbs-regex-alert--error" role="status">
                      <strong>{uiText('命中钩子阻断：')}</strong>
                      <span>{sandboxResult.evalResult.blockReason}</span>
                    </div>
                  )}

                  {sandboxResult.evalResult.additionalContext.length > 0 && (
                    <div className="hbs-regex-alert" role="status">
                      <strong>{uiText('触发钩子上下文注入：')}</strong>
                      {sandboxResult.evalResult.additionalContext.map((ctx, idx) => (
                        <span key={idx}>{ctx}</span>
                      ))}
                    </div>
                  )}

                  {sandboxResult.vaultEntries.length > 0 && (
                    <div className="hbs-regex-field">
                      <span className="hbs-regex-label">{uiText('本地流式回填还原验证与保管箱映射')}</span>
                      <div className="hbs-regex-preview-box" data-testid="regex-sandbox-rehydrated">
                        {sandboxResult.streamingRehydrated}
                      </div>
                      <div className="hbs-regex-vault-table">
                        {sandboxResult.vaultEntries.map((entry) => (
                          <span key={entry.token} className="hbs-regex-tag hbs-regex-tag--success">
                            {entry.token} ↔ {entry.original}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="hbs-regex-modal-footer">
              <span className="hbs-regex-field-hint">
                {uiText('当前已启用 {{active}} 条规则（含 {{builtin}} 组内置预设）', {
                  active: activeRuleCount,
                  builtin: BUILTIN_REGEX_RULE_PACKS.length,
                })}
              </span>
              <div className="hbs-regex-modal-footer-end">
                <button type="button" className="hbs-regex-btn" onClick={() => setSandboxOpen(false)}>
                  {uiText('关闭')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
