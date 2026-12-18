// SPDX-License-Identifier: MPL-2.0

export const REGEX_STAGES = [
  'user_input',
  'tool_read',
  'prompt_projection',
  'output_persist',
  'display',
  'tts',
] as const

export type RegexStage = typeof REGEX_STAGES[number]

export const REGEX_SCOPE_TIERS = [
  'global',
  'scene',
  'workspace',
  'files',
] as const

export type RegexScopeTier = typeof REGEX_SCOPE_TIERS[number]

export type RegexMatchMode = 'regex' | 'dictionary'

export interface RegexScope {
  readonly tier: RegexScopeTier
  readonly sceneMatchers?: readonly string[] | undefined
  readonly workspacePaths?: readonly string[] | undefined
  readonly fileGlobs?: readonly string[] | undefined
  readonly modelMatchers?: readonly string[] | undefined
  readonly minDepth?: number | undefined
  readonly maxDepth?: number | undefined
}

export type RegexAction =
  | Readonly<{
      type: 'replace'
      replacement: string
    }>
  | Readonly<{
      type: 'vault'
      category: string
      remoteOnly?: boolean | undefined
    }>
  | Readonly<{
      type: 'hook'
      effect: 'block' | 'inject_context'
      reason?: string | undefined
      additionalContext?: string | undefined
    }>

export interface RegexRule {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly enabled: boolean
  readonly matchMode: RegexMatchMode
  readonly pattern: string
  readonly flags?: string | undefined
  readonly dictionary?: readonly string[] | undefined
  readonly stages: readonly RegexStage[]
  readonly action: RegexAction
  readonly skipCodeBlocks: boolean
  readonly scope?: RegexScope | undefined
}

export type RegexRulePackSource = 'builtin' | 'user' | 'plugin'

export interface RegexRulePack {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly enabled: boolean
  readonly source: RegexRulePackSource
  readonly pluginId?: string | undefined
  readonly pluginName?: string | undefined
  readonly scope: RegexScope
  readonly rules: readonly RegexRule[]
}

export interface RegexRulePackContribution {
  readonly id: string
  readonly name: string
  readonly description?: string | undefined
  readonly defaultEnabled?: boolean | undefined
  readonly scope: RegexScope
  readonly rules: readonly RegexRule[]
}

export interface RegexPackOverride {
  readonly enabled?: boolean | undefined
  readonly disabledRuleIds?: readonly string[] | undefined
  readonly enabledRuleIds?: readonly string[] | undefined
  readonly scope?: RegexScope | undefined
}

export interface RegexPackOverridePatch {
  readonly enabled?: boolean | undefined
  readonly disabledRuleIds?: readonly string[] | undefined
  readonly enabledRuleIds?: readonly string[] | undefined
  readonly scope?: RegexScope | null | undefined
}

export interface RegexRulesDiagnostic {
  readonly path: string
  readonly message: string
}

export interface RegexRulesSettings {
  readonly schemaVersion: 1
  /** Original JSON preserved so unknown fields and unrecognized entries are never silently dropped. */
  readonly document: Record<string, unknown>
  readonly packs: readonly RegexRulePack[]
  readonly builtinOverrides: Readonly<Record<string, RegexPackOverride>>
  readonly pluginOverrides: Readonly<Record<string, RegexPackOverride>>
  readonly diagnostics: readonly RegexRulesDiagnostic[]
}

export interface RegexRulesUpdate {
  readonly packs?: readonly RegexRulePack[] | undefined
  readonly upsertPacks?: readonly RegexRulePack[] | undefined
  readonly removePackIds?: readonly string[] | undefined
  readonly builtinOverrides?: Readonly<Record<string, RegexPackOverridePatch | null>> | undefined
  readonly pluginOverrides?: Readonly<Record<string, RegexPackOverridePatch | null>> | undefined
}

export type RegexRulesImportResult =
  | Readonly<{
      ok: true
      settings: RegexRulesSettings
      importedPackCount: number
      importedRuleCount: number
      format: 'hbs' | 'sillytavern'
    }>
  | Readonly<{
      ok: false
      error: string
    }>

export const REGEX_RULES_CHANNELS = {
  get: 'config:regex-rules:get',
  update: 'config:regex-rules:update',
  validate: 'config:regex-rules:validate-import',
  import: 'config:regex-rules:import',
  export: 'config:regex-rules:export',
  changed: 'config:regex-rules:changed',
} as const

export interface RegexRulesWorkbenchApi {
  getRegexRules(): Promise<RegexRulesSettings>
  updateRegexRules(patch: RegexRulesUpdate): Promise<RegexRulesSettings>
  validateRegexRulesImport(json: string): Promise<RegexRulesImportResult>
  importRegexRules(json: string): Promise<RegexRulesImportResult>
  exportRegexRules(packIds?: readonly string[]): Promise<string>
  onRegexRulesChanged(listener: (settings: RegexRulesSettings) => void): () => void
}

export const BUILTIN_REGEX_RULE_PACKS: readonly RegexRulePack[] = Object.freeze([
  Object.freeze({
    id: 'builtin.tts-clean',
    name: '语音朗读净化',
    description: '在语音合成前自动剥离 Markdown 格式符号、围栏代码块与裸露网址，提升朗读听感。',
    enabled: true,
    source: 'builtin',
    scope: Object.freeze({ tier: 'global' }),
    rules: Object.freeze([
      Object.freeze({
        id: 'builtin.tts-clean.fenced-code',
        name: '折叠围栏代码块',
        description: '将三反引号代码块替换为短停顿提示，避免逐字朗读代码符号。',
        enabled: true,
        matchMode: 'regex',
        pattern: '```[\\s\\S]*?```',
        flags: 'gu',
        stages: Object.freeze(['tts'] as const),
        action: Object.freeze({ type: 'replace', replacement: '（代码片段已略过）' }),
        skipCodeBlocks: false,
      }),
      Object.freeze({
        id: 'builtin.tts-clean.md-links',
        name: '保留 Markdown 链接文字',
        description: '仅朗读链接标题文本，跳过括号内的网址。',
        enabled: true,
        matchMode: 'regex',
        pattern: '\\[([^\\]]+)\\]\\((?:https?:\\/\\/|hongbaoshu:\\/\\/)[^)]+\\)',
        flags: 'gu',
        stages: Object.freeze(['tts'] as const),
        action: Object.freeze({ type: 'replace', replacement: '$1' }),
        skipCodeBlocks: false,
      }),
      Object.freeze({
        id: 'builtin.tts-clean.bare-urls',
        name: '过滤裸露网址',
        description: '移除正文中的 http/https 长链接。',
        enabled: true,
        matchMode: 'regex',
        pattern: 'https?:\\/\\/[^\\s)）\\]>]+',
        flags: 'giu',
        stages: Object.freeze(['tts'] as const),
        action: Object.freeze({ type: 'replace', replacement: '' }),
        skipCodeBlocks: false,
      }),
      Object.freeze({
        id: 'builtin.tts-clean.md-symbols',
        name: '剥离标题井号与粗斜体星号',
        description: '移除行首 # 标题标记、**粗体**、~~删除线~~ 与行内反引号。',
        enabled: true,
        matchMode: 'regex',
        pattern: '(?:^\\s*#{1,6}\\s+|\\*{1,3}|~~|`)',
        flags: 'gmu',
        stages: Object.freeze(['tts'] as const),
        action: Object.freeze({ type: 'replace', replacement: '' }),
        skipCodeBlocks: false,
      }),
    ]),
  }),
  Object.freeze({
    id: 'builtin.official-doc-format',
    name: '公文国标标点归正',
    description: '在模型输出或落盘时自动将发文字号中的常见错误括号修正为国标六角括号〔〕。',
    enabled: false,
    source: 'builtin',
    scope: Object.freeze({ tier: 'global' }),
    rules: Object.freeze([
      Object.freeze({
        id: 'builtin.official-doc-format.doc-number-brackets',
        name: '发文字号六角括号归正',
        description: '将如「政发[2026]12号」或「政发(2026)12号」规范为「政发〔2026〕12号」。',
        enabled: true,
        matchMode: 'regex',
        pattern: '([发字函办]\\s*)[(\\[（【]((?:19|20)\\d{2})[)\\]）】](\\s*\\d+\\s*号)',
        flags: 'gu',
        stages: Object.freeze(['output_persist'] as const),
        action: Object.freeze({ type: 'replace', replacement: '$1〔$2〕$3' }),
        skipCodeBlocks: true,
      }),
    ]),
  }),
  Object.freeze({
    id: 'builtin.privacy-vault-basic',
    name: '基础证件与联系方式双向脱敏',
    description: '发送给远程云端模型前自动将身份证号、手机号与邮箱替换为语义令牌，回复与写盘时自动还原。',
    enabled: false,
    source: 'builtin',
    scope: Object.freeze({ tier: 'global' }),
    rules: Object.freeze([
      Object.freeze({
        id: 'builtin.privacy-vault-basic.cn-id',
        name: '18 位身份证号脱敏',
        enabled: true,
        matchMode: 'regex',
        pattern: '(?<![0-9A-Za-z])[1-9]\\d{5}(?:19|20)\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])\\d{3}[0-9Xx](?![0-9A-Za-z])',
        flags: 'gu',
        stages: Object.freeze(['prompt_projection', 'tool_read'] as const),
        action: Object.freeze({ type: 'vault', category: '身份证号', remoteOnly: true }),
        skipCodeBlocks: false,
      }),
      Object.freeze({
        id: 'builtin.privacy-vault-basic.cn-phone',
        name: '中国大陆手机号脱敏',
        enabled: true,
        matchMode: 'regex',
        pattern: '(?<!\\d)1[3-9]\\d{9}(?!\\d)',
        flags: 'gu',
        stages: Object.freeze(['prompt_projection', 'tool_read'] as const),
        action: Object.freeze({ type: 'vault', category: '手机号', remoteOnly: true }),
        skipCodeBlocks: false,
      }),
      Object.freeze({
        id: 'builtin.privacy-vault-basic.email',
        name: '电子邮箱脱敏',
        enabled: true,
        matchMode: 'regex',
        pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}',
        flags: 'gu',
        stages: Object.freeze(['prompt_projection', 'tool_read'] as const),
        action: Object.freeze({ type: 'vault', category: '邮箱', remoteOnly: true }),
        skipCodeBlocks: false,
      }),
    ]),
  }),
])
