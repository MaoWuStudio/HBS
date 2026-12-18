// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import { readAgentHookConfiguration } from './agents/agentHooks'
import { localizeComposerCommands, parseComposerCommand } from './commands/composerCommandMatching'
import { EN_US_MESSAGES, type TranslationKey } from './i18n/catalogs/en-US'
import { ZH_CN_MESSAGES } from './i18n/catalogs/zh-CN'
import {
  SUPPORTED_APP_LOCALES,
  createTranslator,
  detectAppLocale,
  ensureLocaleMessagesLoaded,
  isLocaleMessagesLoaded,
  normalizeLocale,
  normalizeLocalePreference,
  pickByLocale,
  registerLocaleMessages,
  resolveLocaleFallbackChain,
  translate,
} from './i18n/core'
import { resolveMonoFontFallbackStack, resolveUiFontFallbackStack } from './i18n/fontStacks'
import { formatHongbaoshuAddress, parseHongbaoshuAddress, type HongbaoshuAddress } from './links/hongbaoshuAddress'
import {
  BUILTIN_REGEX_RULE_PACKS,
  compileSafeRegex,
  createStreamingVaultRehydrator,
  evaluateRegexPipeline,
  extractPrivacySafeSkeleton,
  mergeRegexRulesUpdate,
  readRegexRulesSettings,
  RegexSessionVault,
  resolveEffectiveRegexPacks,
  transformPreservingCodeBlocks,
  validateRegexRulesImport,
  type RegexRulePack,
} from './regex/index'

describe('safeRegex compiler and ReDoS guard', () => {
  it('parses slash literals, canonicalizes flags, and isolates lastIndex across calls', () => {
    const first = compileSafeRegex('/foo\\/bar/ig')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.flags).toBe('gi')
    expect(first.regex.exec('FOO/bar foo/BAR')?.[0]).toBe('FOO/bar')

    const second = compileSafeRegex('/foo\\/bar/ig')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.regex.lastIndex).toBe(0)
    expect(second.regex.exec('FOO/bar')?.index).toBe(0)
  })

  it('rejects catastrophic backtracking patterns (ReDoS)', () => {
    for (const dangerous of ['(a+)+', '(.*)*', '([a-z]+)+$', '((?:a|b)+)*', '(a|aa)+']) {
      const result = compileSafeRegex(dangerous, { parseSlashLiteral: false })
      expect(result.ok, dangerous).toBe(false)
      if (!result.ok) {
        expect(['redos_nested_quantifier', 'redos_overlapping_alternation']).toContain(result.code)
      }
    }
  })

  it('accepts safe real-world expressions including IPv4 and official document brackets', () => {
    expect(compileSafeRegex('(?:\\d{1,3}\\.){3}\\d{1,3}', { parseSlashLiteral: false }).ok).toBe(true)
    expect(compileSafeRegex('([发字函办]\\s*)[(\\[（【]((?:19|20)\\d{2})[)\\]）】](\\s*\\d+\\s*号)', { parseSlashLiteral: false }).ok).toBe(true)
  })

  it('protects AgentHook matcher validation against ReDoS while accepting valid matchers', () => {
    expect(readAgentHookConfiguration({
      schemaVersion: 1,
      hooks: [{ id: 'h1', name: 'safe', event: 'PreToolUse', command: 'echo ok', matcher: '^(?:bash|write_file)$', enabled: true }],
    }).hooks).toHaveLength(1)

    expect(() => readAgentHookConfiguration({
      schemaVersion: 1,
      hooks: [{ id: 'h2', name: 'evil', event: 'PreToolUse', command: 'echo ok', matcher: '(a+)+$', enabled: true }],
    })).toThrow('agent_hook_invalid')
  })
})

describe('codeBlockSegments protection', () => {
  it('preserves fenced backtick, tilde, and inline code spans while transforming prose', () => {
    const source = [
      '正文引号 "hello" 与行内代码 `const a = "keep"`。',
      '```ts',
      'const msg = "do not touch";',
      '```',
      '~~~json',
      '{"k": "keep_tilde"}',
      '~~~',
      '结尾 "world"。',
    ].join('\n')

    const result = transformPreservingCodeBlocks(source, (prose) => prose.replace(/"([^"]+)"/gu, '“$1”'))
    expect(result).toContain('正文引号 “hello” 与行内代码 `const a = "keep"`。')
    expect(result).toContain('const msg = "do not touch";')
    expect(result).toContain('{"k": "keep_tilde"}')
    expect(result).toContain('结尾 “world”。')
  })
})

describe('RegexSessionVault, streaming rehydrator, and skeleton extractor', () => {
  it('assigns deterministic session tokens and rehydrates split streaming chunks and drifted brackets', () => {
    const vault = new RegexSessionVault()
    const t1 = vault.maskValue('王建国', '人名')
    const t2 = vault.maskValue('李明', '人名')
    const t1Again = vault.maskValue('王建国', '人名')
    expect(t1).toBe('⟦人名#1⟧')
    expect(t2).toBe('⟦人名#2⟧')
    expect(t1Again).toBe('⟦人名#1⟧')

    const drifted = '经研究，决定任命 [ 人名#1 ] 与 【人名#2】 共同负责。'
    const rehydrated = vault.rehydrateText(drifted)
    expect(rehydrated.text).toBe('经研究，决定任命 王建国 与 李明 共同负责。')
    expect(rehydrated.replacedCount).toBe(2)

    expect(vault.verifyRequiredTokens('仅提到了 ⟦人名#1⟧').missingTokens).toEqual(['⟦人名#2⟧'])
    expect(vault.verifyRequiredTokens('已还原 王建国 和 ⟦人名#2⟧').missingTokens).toEqual([])

    const stream = createStreamingVaultRehydrator(vault)
    const chunks = ['你好，', '⟦人', '名#', '1⟧与', '[人名', '#2]', '同志！[普通', '方括号]']
    let output = ''
    for (const chunk of chunks) {
      output += stream.push(chunk)
    }
    output += stream.flush()
    expect(output).toBe('你好，王建国与李明同志！[普通方括号]')
  })

  it('extracts a privacy-safe structural skeleton without leaking real names or digits', () => {
    const sample = '姓名：王建国\n身份证号：110108199005121234\n发文字号：粤政发〔2026〕18号'
    const skeleton = extractPrivacySafeSkeleton(sample)
    expect(skeleton).toContain('姓名：<汉字×3>')
    expect(skeleton).toContain('身份证号：<数字×18>')
    expect(skeleton).toContain('发文字号：<汉字×3>〔<数字×4>〕<数字×2><汉字×1>')
    expect(skeleton).not.toContain('王建国')
    expect(skeleton).not.toContain('110108199005121234')
    expect(skeleton).not.toContain('2026')
  })
})

describe('evaluateRegexPipeline scopes, dictionary priority, hook effects, and imports', () => {
  it('applies builtin TTS clean pack to strip fenced code, markdown links, bare URLs, and symbols', () => {
    const settings = readRegexRulesSettings(undefined)
    const packs = resolveEffectiveRegexPacks(settings)
    const sample = '## 标题\n请看 [文档](https://example.com/a) 和 **重点** https://example.com/raw\n```js\nconsole.log(1)\n```'
    const result = evaluateRegexPipeline({ text: sample, stage: 'tts', packs })
    expect(result.changed).toBe(true)
    expect(result.text).toContain('标题')
    expect(result.text).toContain('文档')
    expect(result.text).toContain('重点')
    expect(result.text).toContain('（代码片段已略过）')
    expect(result.text).not.toContain('https://example.com')
    expect(result.text).not.toContain('**')
    expect(result.text).not.toContain('##')
  })

  it('enforces longest-match-first in dictionary mode and respects workspace/file/depth/remoteOnly scopes', () => {
    const vault = new RegexSessionVault()
    const customPack: RegexRulePack = {
      id: 'user.gov',
      name: '政务脱敏',
      enabled: true,
      source: 'user',
      scope: { tier: 'workspace', workspacePaths: ['D:\\政务材料'] },
      rules: [
        {
          id: 'r-dict',
          name: '干部名录',
          enabled: true,
          matchMode: 'dictionary',
          pattern: '',
          dictionary: ['王建国', '王建国局长'],
          stages: ['prompt_projection'],
          action: { type: 'vault', category: '人员', remoteOnly: true },
          skipCodeBlocks: true,
        },
        {
          id: 'r-hook-block',
          name: '拦截私钥',
          enabled: true,
          matchMode: 'regex',
          pattern: 'sk-[A-Za-z0-9]{12,}',
          flags: 'gu',
          stages: ['user_input'],
          action: { type: 'hook', effect: 'block', reason: '检测到 API 密钥' },
          skipCodeBlocks: false,
          scope: { tier: 'files', fileGlobs: ['*.env', '*.docx'] },
        },
        {
          id: 'r-hook-inject',
          name: '世界书设定注入',
          enabled: true,
          matchMode: 'dictionary',
          pattern: '',
          dictionary: ['青云宗'],
          stages: ['prompt_projection'],
          action: { type: 'hook', effect: 'inject_context', additionalContext: '【青云宗设定】位于东海之滨。' },
          skipCodeBlocks: true,
          scope: { tier: 'global', minDepth: 0, maxDepth: 2 },
        },
      ],
    }

    const wrongWs = evaluateRegexPipeline({
      text: '王建国局长与王建国参会',
      stage: 'prompt_projection',
      packs: [customPack],
      context: { workspacePath: 'D:/小说目录', isRemoteProvider: true },
      vault,
    })
    expect(wrongWs.text).toBe('王建国局长与王建国参会')

    const localProvider = evaluateRegexPipeline({
      text: '王建国局长与王建国参会',
      stage: 'prompt_projection',
      packs: [customPack],
      context: { workspacePath: 'D:/政务材料/2026', isRemoteProvider: false },
      vault,
    })
    expect(localProvider.text).toBe('王建国局长与王建国参会')

    const masked = evaluateRegexPipeline({
      text: '王建国局长与王建国前往青云宗。',
      stage: 'prompt_projection',
      packs: [customPack],
      context: { workspacePath: 'D:/政务材料/2026', isRemoteProvider: true, messageDepth: 1 },
      vault,
      collectMatches: true,
    })
    expect(masked.text).toBe('⟦人员#1⟧与⟦人员#2⟧前往青云宗。')
    expect(masked.additionalContext).toEqual(['【青云宗设定】位于东海之滨。'])
    expect(vault.rehydrateText(masked.text).text).toBe('王建国局长与王建国前往青云宗。')

    const deep = evaluateRegexPipeline({
      text: '提及青云宗',
      stage: 'prompt_projection',
      packs: [customPack],
      context: { messageDepth: 5 },
    })
    expect(deep.additionalContext).toEqual([])

    const blocked = evaluateRegexPipeline({
      text: 'KEY=sk-1234567890abcdef',
      stage: 'user_input',
      packs: [customPack],
      context: { filePath: 'configs/prod.env' },
    })
    expect(blocked.blocked).toBe(true)
    expect(blocked.blockReason).toBe('检测到 API 密钥')
  })

  it('imports SillyTavern regex JSON scripts and isolates malformed rules cleanly', () => {
    const stJson = JSON.stringify([
      {
        id: 'st-1',
        scriptName: '隐藏思考标签',
        findRegex: '/<status>[\\s\\S]*?<\\/status>/g',
        replaceString: '',
        placement: [2],
        markdownOnly: true,
        disabled: false,
      },
      {
        id: 'st-bad',
        scriptName: '危险回溯',
        findRegex: '/(a+)+/g',
        replaceString: 'x',
        placement: [2],
        disabled: false,
      },
    ])

    const imported = validateRegexRulesImport(stJson)
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.format).toBe('sillytavern')
    expect(imported.importedPackCount).toBe(1)
    expect(imported.importedRuleCount).toBe(1)
    expect(imported.settings.diagnostics).toHaveLength(1)
    expect(imported.settings.packs[0]!.rules[0]!.stages).toEqual(['display'])

    expect(BUILTIN_REGEX_RULE_PACKS.map((p) => p.id)).toContain('builtin.tts-clean')
  })

  it('activates builtin privacy vault globally when enabled and supports workspace scope overrides and reset', () => {
    const enabledDoc = mergeRegexRulesUpdate(undefined, {
      builtinOverrides: { 'builtin.privacy-vault-basic': { enabled: true } },
    })
    const globalPacks = resolveEffectiveRegexPacks(readRegexRulesSettings(enabledDoc))
    const vaultPack = globalPacks.find((pack) => pack.id === 'builtin.privacy-vault-basic')
    expect(vaultPack?.enabled).toBe(true)
    expect(vaultPack?.scope).toEqual({ tier: 'global' })

    const chatMasked = evaluateRegexPipeline({
      text: '联系人 13812345678，证件 110108199005121234',
      stage: 'prompt_projection',
      packs: globalPacks,
      context: { sceneIds: ['chat'], isRemoteProvider: true },
    })
    expect(chatMasked.text).toContain('⟦手机号#1⟧')
    expect(chatMasked.text).toContain('⟦身份证号#1⟧')
    expect(chatMasked.text).not.toContain('13812345678')

    const scopedDoc = mergeRegexRulesUpdate(enabledDoc, {
      builtinOverrides: {
        'builtin.privacy-vault-basic': {
          scope: { tier: 'workspace', workspacePaths: ['D:/政务材料'] },
        },
      },
    })
    const scopedPacks = resolveEffectiveRegexPacks(readRegexRulesSettings(scopedDoc))
    const outsideWs = evaluateRegexPipeline({
      text: '手机号 13812345678',
      stage: 'prompt_projection',
      packs: scopedPacks,
      context: { sceneIds: ['chat'], workspacePath: 'D:/小说目录', isRemoteProvider: true },
    })
    expect(outsideWs.text).toBe('手机号 13812345678')

    const insideWs = evaluateRegexPipeline({
      text: '手机号 13812345678',
      stage: 'prompt_projection',
      packs: scopedPacks,
      context: { sceneIds: ['chat'], workspacePath: 'D:/政务材料/2026', isRemoteProvider: true },
    })
    expect(insideWs.text).toBe('手机号 ⟦手机号#1⟧')

    const resetDoc = mergeRegexRulesUpdate(scopedDoc, {
      builtinOverrides: { 'builtin.privacy-vault-basic': { scope: null } },
    })
    const resetPacks = resolveEffectiveRegexPacks(readRegexRulesSettings(resetDoc))
    expect(resetPacks.find((pack) => pack.id === 'builtin.privacy-vault-basic')?.scope).toEqual({ tier: 'global' })
  })
})

describe('i18n catalogs', () => {
  function extractPlaceholders(template: string): string[] {
    return [...template.matchAll(/\{\{([^}]+)\}\}/g)]
      .map((match) => match[1])
      .sort()
  }

  function findCorruptedCodePoint(text: string): string | null {
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code === 0xfffd) return 'U+FFFD replacement character'
      if (code >= 0xe000 && code <= 0xf8ff) return `Private Use Area U+${code.toString(16).toUpperCase()}`
      if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(i + 1)
        if (!(low >= 0xdc00 && low <= 0xdfff)) return 'unpaired high surrogate'
        i += 1
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return 'unpaired low surrogate'
      }
    }
    return null
  }

  it('keeps complete 100% key parity between English and Simplified Chinese catalogs', () => {
    const englishKeys = Object.keys(EN_US_MESSAGES)
    const chineseKeys = Object.keys(ZH_CN_MESSAGES)

    expect(englishKeys.length).toBeGreaterThan(7000)
    expect(chineseKeys.length).toBe(englishKeys.length)
    expect(chineseKeys.every((key) => key in EN_US_MESSAGES)).toBe(true)
  })

  it('keeps placeholders aligned and free of corrupted glyphs in English and Chinese', () => {
    for (const [key, englishTemplate] of Object.entries(EN_US_MESSAGES)) {
      const chineseTemplate = ZH_CN_MESSAGES[key as TranslationKey]
      expect(chineseTemplate, key).toBeDefined()
      expect(extractPlaceholders(chineseTemplate ?? ''), key).toEqual(
        extractPlaceholders(englishTemplate),
      )
      expect(findCorruptedCodePoint(englishTemplate), `en-US:${key}`).toBeNull()
      expect(findCorruptedCodePoint(chineseTemplate ?? ''), `zh-CN:${key}`).toBeNull()
    }
  })

  it('loads all 11 supported locales with complete coverage, aligned placeholders, valid slash commands, and zero corrupted glyphs', async () => {
    await Promise.all(SUPPORTED_APP_LOCALES.map((locale) => ensureLocaleMessagesLoaded(locale)))

    const lazyCatalogs: Readonly<Record<Exclude<(typeof SUPPORTED_APP_LOCALES)[number], 'en-US' | 'zh-CN'>, Readonly<Record<string, string>>>> = {
      'zh-TW': (await import('./i18n/catalogs/zh-TW')).ZH_TW_MESSAGES,
      'ja-JP': (await import('./i18n/catalogs/ja-JP')).JA_JP_MESSAGES,
      'ko-KR': (await import('./i18n/catalogs/ko-KR')).KO_KR_MESSAGES,
      'fr-FR': (await import('./i18n/catalogs/fr-FR')).FR_FR_MESSAGES,
      'de-DE': (await import('./i18n/catalogs/de-DE')).DE_DE_MESSAGES,
      'es-ES': (await import('./i18n/catalogs/es-ES')).ES_ES_MESSAGES,
      'ru-RU': (await import('./i18n/catalogs/ru-RU')).RU_RU_MESSAGES,
      'pt-BR': (await import('./i18n/catalogs/pt-BR')).PT_BR_MESSAGES,
      'it-IT': (await import('./i18n/catalogs/it-IT')).IT_IT_MESSAGES,
    }

    const englishKeys = Object.keys(EN_US_MESSAGES) as TranslationKey[]
    for (const locale of SUPPORTED_APP_LOCALES) {
      expect(isLocaleMessagesLoaded(locale), locale).toBe(true)
      const directCatalog =
        locale === 'en-US'
          ? EN_US_MESSAGES
          : locale === 'zh-CN'
            ? ZH_CN_MESSAGES
            : lazyCatalogs[locale]
      const missingKeys = englishKeys.filter((key) => directCatalog[key] === undefined)
      expect(missingKeys, `${locale} missing catalog keys`).toEqual([])

      for (const key of englishKeys) {
        const localized = translate(locale, key)
        if (!key.endsWith('.aliases') && EN_US_MESSAGES[key].length > 0 && (ZH_CN_MESSAGES[key]?.length ?? 0) > 0) {
          expect(localized.length, `${locale}:${key}`).toBeGreaterThan(0)
        }
        expect(extractPlaceholders(localized), `${locale}:${key}`).toEqual(
          extractPlaceholders(EN_US_MESSAGES[key]),
        )
        expect(findCorruptedCodePoint(localized), `${locale}:${key}`).toBeNull()
      }

      const commands = localizeComposerCommands(createTranslator(locale))
      for (const command of commands) {
        expect(parseComposerCommand(command.name, commands)?.command.id, `${locale}:${command.id}`).toBe(
          command.id,
        )
      }
    }
  })

  it('fails closed when MCP arguments cannot be displayed safely', () => {
    expect(EN_US_MESSAGES['permissions.approval.mcp.argumentsUnavailable'])
      .toMatch(/could not be displayed safely.*Do not approve/u)
    expect(ZH_CN_MESSAGES['permissions.approval.mcp.argumentsUnavailable'])
      .toMatch(/无法安全显示.*请勿批准/u)
  })
})

describe('i18n runtime and font fallback stacks', () => {
  it.each([
    ['zh', 'zh-CN'],
    ['zh-CN', 'zh-CN'],
    ['ZH-hans', 'zh-CN'],
    ['zh-TW', 'zh-TW'],
    ['zh-HK', 'zh-TW'],
    ['zh-Hant-MO', 'zh-TW'],
    ['en', 'en-US'],
    ['en-GB', 'en-US'],
    ['EN-us', 'en-US'],
    ['ja', 'ja-JP'],
    ['ja-JP', 'ja-JP'],
    ['ko-KR', 'ko-KR'],
    ['fr-CA', 'fr-FR'],
    ['de-AT', 'de-DE'],
    ['es-MX', 'es-ES'],
    ['ru', 'ru-RU'],
    ['ru-RU', 'ru-RU'],
    ['pt-PT', 'pt-BR'],
    ['pt-BR', 'pt-BR'],
    ['it', 'it-IT'],
    ['it-IT', 'it-IT'],
    ['nl-NL', null],
    ['', null],
    [null, null],
    [undefined, null],
  ] as const)('normalizes %s to %s', (input, expected) => {
    expect(normalizeLocale(input)).toBe(expected)
  })

  it('detects the first supported locale and defaults unsupported locales to English', () => {
    expect(detectAppLocale(['nl-NL', 'zh-Hans', 'en-US'])).toBe('zh-CN')
    expect(detectAppLocale(['nl-NL', 'ru-RU', 'en-US'])).toBe('ru-RU')
    expect(detectAppLocale(['fr-FR', 'de-DE'])).toBe('fr-FR')
    expect(detectAppLocale('zh-TW')).toBe('zh-TW')
    expect(detectAppLocale(['nl-NL', 'sv-SE'])).toBe('en-US')
    expect(detectAppLocale(null)).toBe('en-US')
    expect(normalizeLocalePreference('ja-JP')).toBe('ja-JP')
    expect(normalizeLocalePreference('unknown')).toBe('system')
  })

  it('resolves locale fallback chains cleanly when partial catalogs omit keys', async () => {
    expect(resolveLocaleFallbackChain('zh-TW')).toEqual(['zh-TW', 'zh-CN', 'en-US'])
    expect(resolveLocaleFallbackChain('ja-JP')).toEqual(['ja-JP', 'en-US'])
    expect(
      pickByLocale('zh-TW', { 'en-US': 'EN', 'zh-CN': 'ZH-CN' }),
    ).toBe('ZH-CN')
    expect(
      pickByLocale('fr-FR', { 'en-US': 'EN', 'zh-CN': 'ZH-CN' }),
    ).toBe('EN')

    await ensureLocaleMessagesLoaded('zh-TW')
    const fullZhTw = { ...(await import('./i18n/catalogs/zh-TW')).ZH_TW_MESSAGES }
    registerLocaleMessages('zh-TW', {})
    try {
      expect(translate('zh-TW', 'common.user')).toBe(ZH_CN_MESSAGES['common.user'])
    } finally {
      registerLocaleMessages('zh-TW', fullZhTw)
    }
  })

  it('builds script-appropriate CJK, symbol, and emoji font fallback chains', () => {
    expect(resolveUiFontFallbackStack('zh-TW')).toContain('Microsoft JhengHei UI')
    expect(resolveUiFontFallbackStack('ja-JP')).toContain('Yu Gothic UI')
    expect(resolveUiFontFallbackStack('ko-KR')).toContain('Malgun Gothic')
    expect(resolveUiFontFallbackStack('zh-CN')).toContain('Segoe UI Emoji')
    expect(resolveMonoFontFallbackStack('ja-JP')).toContain('Segoe UI Symbol')
  })

  it('interpolates string and numeric parameters without consuming missing ones', () => {
    expect(translate('en-US', 'chatSlash.planStepMeta', { completed: 2, total: 3 })).toBe(
      '2/3 steps',
    )
    expect(translate('en-US', 'chatSlash.planStepMeta', { completed: 2 })).toBe(
      '2/{{total}} steps',
    )
  })

  it('returns an unknown runtime key unchanged', () => {
    expect(translate('zh-CN', 'test.unknown' as TranslationKey)).toBe('test.unknown')
  })

  it('creates a locale-bound translator', () => {
    const t = createTranslator('zh-CN')
    expect(t('common.user')).toBe(translate('zh-CN', 'common.user'))
  })
})

describe('HongBaoShu resource addresses', () => {
  it.each<HongbaoshuAddress>([
    { kind: 'session' },
    { kind: 'session', sessionId: '17b7c395-ff39-40ea-9762-3cb34dc8ee49' },
    { kind: 'session', sessionId: 'imported / 会话?#%' },
    { kind: 'help', path: '' },
    { kind: 'help', path: '使用帮助/权限与审批.md' },
    { kind: 'help', path: '参考/100% #1.md' },
    { kind: 'settings' },
    { kind: 'settings', section: 'appearance', key: 'appearance.themePreset' },
    { kind: 'settings', section: 'ext:notes', key: '名称/配色#1' },
    { kind: 'book', fingerprint: 'fp-tide' },
    { kind: 'book', fingerprint: 'fp-tide', chapter: 57, paragraph: 66 },
    { kind: 'book', fingerprint: 'fp-tide', chapter: 1, paragraph: 0 },
    { kind: 'book', fingerprint: 'fp-tide', chapter: 57, page: 0 },
    { kind: 'book', fingerprint: '指纹 /?#%', chapter: 1 },
    { kind: 'doc', fileId: 'tnote' },
    { kind: 'doc', fileId: 'pdf-1', page: 3 },
    { kind: 'doc', fileId: 'doc-1', block: 'c14-p2' },
    { kind: 'doc', fileId: '导入 /?#%', block: '块 /?#%2F' },
  ])('round trips resource identity without assuming UUIDs: %j', (address) => {
    expect(parseHongbaoshuAddress(formatHongbaoshuAddress(address))).toEqual(address)
  })

  it('accepts readable Chinese help addresses and case-insensitive schemes', () => {
    expect(parseHongbaoshuAddress('HongBaoShu://HELP/使用帮助/设置.md')).toEqual({ kind: 'help', path: '使用帮助/设置.md' })
    expect(parseHongbaoshuAddress('hongbaoshu://session')).toEqual({ kind: 'session' })
  })

  it('uses the mobile position syntax and keeps legacy book page distinct from paragraphs', () => {
    expect(formatHongbaoshuAddress({ kind: 'book', fingerprint: 'fp-tide', chapter: 57, paragraph: 66 })).toBe('hongbaoshu://book/fp-tide?ch=57&p=66')
    expect(parseHongbaoshuAddress('HongBaoShu://BOOK/fp-tide?page=0&ch=57')).toEqual({ kind: 'book', fingerprint: 'fp-tide', chapter: 57, page: 0 })
    expect(formatHongbaoshuAddress({ kind: 'book', fingerprint: 'fp-tide', chapter: 57, page: 0 })).toBe('hongbaoshu://book/fp-tide?ch=57&page=0')
    expect(formatHongbaoshuAddress({ kind: 'doc', fileId: 'doc-1', block: 'c14-p2' })).toBe('hongbaoshu://doc/doc-1?block=c14-p2')
    expect(formatHongbaoshuAddress({ kind: 'doc', fileId: 'pdf-1', page: 3 })).toBe('hongbaoshu://doc/pdf-1?page=3')
    expect(parseHongbaoshuAddress('hongbaoshu://book/fp-tide?%63h=01&p=%30')).toEqual({ kind: 'book', fingerprint: 'fp-tide', chapter: 1, paragraph: 0 })
  })

  it.each([
    'hongbaoshu://book', 'hongbaoshu://book/', 'hongbaoshu://doc', 'hongbaoshu://doc/',
    'hongbaoshu://book/a/b?ch=1&p=0', 'hongbaoshu://doc/a/b?page=1',
    'hongbaoshu://book/%ZZ', 'hongbaoshu://doc/%00', 'hongbaoshu://book/fp?ch=1#part', 'hongbaoshu://doc/file#part',
    'hongbaoshu://book/fp?', 'hongbaoshu://doc/file?', 'hongbaoshu://book/fp?ch', 'hongbaoshu://book/fp?ch=',
    'hongbaoshu://book/fp?ch=1&', 'hongbaoshu://book/fp?ch=1&&p=0', 'hongbaoshu://book/fp?other=1',
    'hongbaoshu://book/fp?ch=1&ch=2', 'hongbaoshu://book/fp?ch=1&p=0&%70=1', 'hongbaoshu://book/fp?ch=1&p=0&page=0',
    'hongbaoshu://book/fp?p=0', 'hongbaoshu://book/fp?page=0', 'hongbaoshu://book/fp?ch=0&p=0',
    'hongbaoshu://book/fp?ch=-1', 'hongbaoshu://book/fp?ch=1&p=-1', 'hongbaoshu://book/fp?ch=1&page=-1',
    'hongbaoshu://book/fp?ch=1&p=0.5', 'hongbaoshu://book/fp?ch=1e2', 'hongbaoshu://book/fp?ch=9007199254740992',
    'hongbaoshu://doc/file?page=0', 'hongbaoshu://doc/file?page=-1', 'hongbaoshu://doc/file?page=1.5',
    'hongbaoshu://doc/file?page=NaN', 'hongbaoshu://doc/file?page=Infinity', 'hongbaoshu://doc/file?page=9007199254740992',
    'hongbaoshu://doc/file?page=1&page=2', 'hongbaoshu://doc/file?page=1&block=c14-p2', 'hongbaoshu://doc/file?ch=1',
    'hongbaoshu://doc/file?block=', 'hongbaoshu://doc/file?block=%ZZ', 'hongbaoshu://doc/file?block=c14-%0ap2',
    'hongbaoshu://help/a?ch=1', 'hongbaoshu://settings/appearance?page=1#key',
  ])('rejects incomplete or ambiguous reading coordinates: %s', address => {
    expect(parseHongbaoshuAddress(address)).toBeNull()
  })

  it.each<HongbaoshuAddress>([
    { kind: 'book', fingerprint: '' }, { kind: 'book', fingerprint: 'fp', chapter: 0 },
    { kind: 'book', fingerprint: 'fp', paragraph: 0 }, { kind: 'book', fingerprint: 'fp', chapter: 1, paragraph: 0, page: 0 },
    { kind: 'book', fingerprint: 'fp', chapter: 1, paragraph: -1 }, { kind: 'book', fingerprint: 'fp', chapter: Number.NaN },
    { kind: 'doc', fileId: '' }, { kind: 'doc', fileId: 'file', page: 0 },
    { kind: 'doc', fileId: 'file', page: 1, block: 'c14-p2' }, { kind: 'doc', fileId: 'file', block: '' },
    { kind: 'doc', fileId: 'file', page: Number.MAX_SAFE_INTEGER + 1 }, { kind: 'doc', fileId: 'file', block: 'c14-\np2' },
  ])('refuses to generate an invalid reading address: %j', address => {
    expect(() => formatHongbaoshuAddress(address)).toThrow(TypeError)
  })

  it.each([
    'https://help/使用帮助.md', 'hongbaoshu://user@help/a.md', 'hongbaoshu://help:80/a.md',
    'hongbaoshu://help/../settings.json', 'hongbaoshu://help/%2e%2e/settings.json',
    'hongbaoshu://help/a/%2e/b.md', 'hongbaoshu://help/a%2fb.md', 'hongbaoshu://help/a%5cb.md',
    'hongbaoshu://help/a\\b.md', 'hongbaoshu://help//a.md', 'hongbaoshu://help/%ZZ',
    'hongbaoshu://help/%00.md', 'hongbaoshu://help/%0a.md', 'hongbaoshu://session\n',
    'hongbaoshu://session/a/b', 'hongbaoshu://session/a#part', 'hongbaoshu://session/a?unknown=1',
    'hongbaoshu://settings/#key', 'hongbaoshu://settings/appearance#', 'hongbaoshu://settings/appearance#%ZZ',
  ])('rejects malformed/ambiguous addresses without rewriting them: %s', (address) => {
    expect(parseHongbaoshuAddress(address)).toBeNull()
  })

  it('keeps percent-encoded text literal after exactly one decode', () => {
    const address = { kind: 'help', path: '参考/%2e%2e.md' } as const
    expect(parseHongbaoshuAddress(formatHongbaoshuAddress(address))).toEqual(address)
    expect(() => formatHongbaoshuAddress({ kind: 'help', path: '../settings.json' })).toThrow(TypeError)
  })
})
