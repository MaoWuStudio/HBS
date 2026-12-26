// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TOOLS_ENGLISH } from '@shared/i18n/catalogs/agentToolsMessages'
import { APPROVAL_USAGE_UI_MESSAGES } from '@shared/i18n/catalogs/approvalUsageUiMessages'
import { BROWSER_SERVICE_COPY } from '@shared/i18n/catalogs/browserServiceMessages'
import { PERMISSION_UI_MESSAGES } from '@shared/i18n/catalogs/permissionUiMessages'
import { ZH_CN_MESSAGES } from '@shared/i18n/catalogs/zh-CN'
import { createTranslator, ensureLocaleMessagesLoaded, getLocaleSourceOverride, type AppLocale } from '@shared/i18n/core'
import { ENGLISH as BROWSER_EN } from '../../plugins/browser/src/translations'
import { BROWSER_SERVICE_ENGLISH } from '../../plugins/browser/src/browserServiceCopy'
import { ENGLISH as TERMINAL_EN } from '../../plugins/terminal/src/translations'
import { ENGLISH as DIFF_EN } from '../../plugins/diff/src/translations'
import { DOCUMENTS_ENGLISH } from '../../plugins/documents/src/translations'
import {
  clearPluginLocaleMessagesForTest,
  ensurePluginLocaleLoaded,
  isPluginLocaleLoaded,
  setPluginLocaleLoaderForTest,
  subscribePluginLocale,
  translatePluginText,
  type PluginLocale,
} from '../../plugins/shared/plugin-i18n'

const LAZY_PLUGIN_LOCALES: readonly PluginLocale[] = [
  'zh-TW',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ru-RU',
  'pt-BR',
  'it-IT',
]

const BROWSER_ACTIVITY_ENGLISH: Readonly<Record<string, string>> = {
  '请在当前会话的浏览器面板查看活动。': 'View activity in the current conversation’s Browser panel.',
  '正在操作': 'Running',
  '已完成': 'Completed',
  '等待处理': 'Waiting',
  '结果待确认': 'Outcome unknown',
  '操作失败': 'Failed',
  '已连接': 'Connected',
  '会话已结束': 'Session ended',
  '最近观测到的标签页': 'Last observed tabs',
  '尚未收到标签页观测结果。': 'No tab observations yet.',
  '最近截图': 'Last screenshot',
  '无头浏览器最近截图': 'Last headless browser screenshot',
  '执行截图操作后，这里会显示页面预览。': 'A preview appears here after a screenshot operation.',
}

const COMPUTER_USE_ENGLISH: Readonly<Record<string, string>> = {
  '桌面控制已就绪': 'Desktop Control Ready',
  '当会话操控本机窗口时，标题栏状态胶囊与对话时间线会实时展示当前步骤，并支持随时暂停、继续或结束操控。':
    'While a conversation controls native windows, the titlebar status pill and chat timeline show live steps and let you pause, resume, or stop at any time.',
  '空闲': 'Idle',
  '正在操控桌面': 'Controlling desktop',
  '已暂停': 'Paused',
}

const PLUGIN_ENGLISH_MAPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  browser: { ...BROWSER_EN, ...BROWSER_SERVICE_ENGLISH, ...BROWSER_ACTIVITY_ENGLISH },
  terminal: TERMINAL_EN,
  diff: DIFF_EN,
  documents: DOCUMENTS_ENGLISH,
  'browser-control': BROWSER_ACTIVITY_ENGLISH,
  'computer-use': COMPUTER_USE_ENGLISH,
}

const CJK_RE = /[\u4e00-\u9fff]/u

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{\{([^}]+)\}\}/g)]
    .map((match) => match[1].trim())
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

describe('bundled plugin lazy i18n catalogs', () => {
  afterEach(() => {
    clearPluginLocaleMessagesForTest()
  })

  it('ships complete 10-locale coverage, aligned placeholders, and clean codepoints for all 6 UI plugins', () => {
    const repoRoot = process.cwd()

    for (const [pluginName, englishMap] of Object.entries(PLUGIN_ENGLISH_MAPS)) {
      const sourceKeys = Object.keys(englishMap)
      expect(sourceKeys.length, pluginName).toBeGreaterThan(0)

      const enJsonPath = path.join(repoRoot, 'plugins', pluginName, 'ui/i18n/en-US.json')
      expect(fs.existsSync(enJsonPath), `${pluginName}:en-US file exists`).toBe(true)
      const enCatalog = JSON.parse(fs.readFileSync(enJsonPath, 'utf8')) as Record<string, string>
      expect(enCatalog, `${pluginName}:en-US matches plugin English map`).toEqual(englishMap)

      for (const locale of LAZY_PLUGIN_LOCALES) {
        const jsonPath = path.join(repoRoot, 'plugins', pluginName, 'ui/i18n', `${locale}.json`)
        expect(fs.existsSync(jsonPath), `${pluginName}:${locale} file exists`).toBe(true)

        const catalog = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, string>
        expect(Object.keys(catalog).length, `${pluginName}:${locale} key count`).toBe(sourceKeys.length)

        for (const [zhSource, enTemplate] of Object.entries(englishMap)) {
          const localized = catalog[zhSource]
          expect(typeof localized, `${pluginName}:${locale}:${zhSource}`).toBe('string')
          expect(localized.length, `${pluginName}:${locale}:${zhSource}`).toBeGreaterThan(0)
          expect(extractPlaceholders(localized), `${pluginName}:${locale}:${zhSource}`).toEqual(
            extractPlaceholders(enTemplate),
          )
          expect(findCorruptedCodePoint(localized), `${pluginName}:${locale}:${zhSource}`).toBeNull()
        }
      }
    }
  })

  it('ships complete 10-locale UI and manifest coverage for the bundled secretary plugin', () => {
    const repoRoot = process.cwd()
    const secretaryEnPath = path.join(repoRoot, 'plugins/secretary/ui/i18n/en-US.json')
    expect(fs.existsSync(secretaryEnPath), 'secretary:en-US file exists').toBe(true)
    const enCatalog = JSON.parse(fs.readFileSync(secretaryEnPath, 'utf8')) as Record<string, string>
    const sourceKeys = Object.keys(enCatalog)
    expect(sourceKeys.length).toBeGreaterThan(0)

    for (const locale of LAZY_PLUGIN_LOCALES) {
      const jsonPath = path.join(repoRoot, 'plugins/secretary/ui/i18n', `${locale}.json`)
      expect(fs.existsSync(jsonPath), `secretary:${locale} file exists`).toBe(true)
      const catalog = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, string>
      expect(Object.keys(catalog).length, `secretary:${locale} key count`).toBe(sourceKeys.length)
      for (const [zhSource, enTemplate] of Object.entries(enCatalog)) {
        const localized = catalog[zhSource]
        expect(typeof localized, `secretary:${locale}:${zhSource}`).toBe('string')
        expect(localized.length, `secretary:${locale}:${zhSource}`).toBeGreaterThan(0)
        expect(extractPlaceholders(localized), `secretary:${locale}:${zhSource}`).toEqual(
          extractPlaceholders(enTemplate),
        )
        expect(findCorruptedCodePoint(localized), `secretary:${locale}:${zhSource}`).toBeNull()
      }
    }

    const manifest = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'plugins/secretary/plugin.json'), 'utf8'),
    ) as { extensions?: { 'com.hongbaoshu'?: { i18n?: Record<string, Record<string, string>> } } }
    const manifestI18n = manifest.extensions?.['com.hongbaoshu']?.i18n ?? {}
    const enManifestKeys = Object.keys(manifestI18n['en-US'] ?? {}).sort()
    expect(enManifestKeys.length).toBeGreaterThan(0)
    for (const locale of LAZY_PLUGIN_LOCALES) {
      const bundle = manifestI18n[locale]
      expect(bundle, `secretary manifest ${locale}`).toBeDefined()
      expect(Object.keys(bundle ?? {}).sort(), `secretary manifest keys ${locale}`).toEqual(enManifestKeys)
      for (const [key, value] of Object.entries(bundle ?? {})) {
        expect(value.length, `secretary manifest ${locale}:${key}`).toBeGreaterThan(0)
        expect(findCorruptedCodePoint(value), `secretary manifest ${locale}:${key}`).toBeNull()
      }
    }
  })

  it('keeps zh-CN and en-US zero-fetch and lazily loads non-base plugin catalogs on demand', async () => {
    const loader = vi.fn(async (locale: PluginLocale) => {
      const file = path.join(process.cwd(), 'plugins/terminal/ui/i18n', `${locale}.json`)
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>
    })
    setPluginLocaleLoaderForTest(loader)

    const notifications = vi.fn()
    const unsubscribe = subscribePluginLocale(notifications)
    try {
      await ensurePluginLocaleLoaded('zh-CN')
      await ensurePluginLocaleLoaded('en-US')
      expect(loader).not.toHaveBeenCalled()
      expect(translatePluginText('zh-CN', '新建终端', TERMINAL_EN)).toBe('新建终端')
      expect(translatePluginText('en-US', '新建终端', TERMINAL_EN)).toBe('New terminal')

      expect(isPluginLocaleLoaded('ja-JP')).toBe(false)
      await ensurePluginLocaleLoaded('ja-JP')
      expect(isPluginLocaleLoaded('ja-JP')).toBe(true)
      expect(loader).toHaveBeenCalledTimes(1)
      expect(loader).toHaveBeenCalledWith('ja-JP')
      expect(notifications).toHaveBeenCalledTimes(1)
      expect(translatePluginText('ja-JP', '新建终端', TERMINAL_EN)).toBe('新規ターミナル')
      expect(translatePluginText('ja-JP', '退出码 {{code}}', TERMINAL_EN, { code: 130 })).toContain('130')
    } finally {
      unsubscribe()
    }
  })

  it('ensures every CJK UI literal in bundled plugin sources is backed by its plugin catalog', () => {
    const repoRoot = process.cwd()
    const unmapped: string[] = []

    const tsPluginTargets: ReadonlyArray<readonly [string, string, Readonly<Record<string, string>>]> = [
      ['browser', path.join(repoRoot, 'plugins/browser/src'), PLUGIN_ENGLISH_MAPS.browser!],
      ['terminal', path.join(repoRoot, 'plugins/terminal/src'), PLUGIN_ENGLISH_MAPS.terminal!],
      ['diff', path.join(repoRoot, 'plugins/diff/src'), PLUGIN_ENGLISH_MAPS.diff!],
      ['documents', path.join(repoRoot, 'plugins/documents/src'), PLUGIN_ENGLISH_MAPS.documents!],
      ['computer-use', path.join(repoRoot, 'plugins/computer-use/ui'), PLUGIN_ENGLISH_MAPS['computer-use']!],
    ]

    for (const [pluginName, dir, englishMap] of tsPluginTargets) {
      function walkPluginDir(currentDir: string) {
        for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
          const fullPath = path.join(currentDir, entry.name)
          if (entry.isDirectory()) {
            walkPluginDir(fullPath)
            continue
          }
          if (
            !/\.(ts|tsx|js|mjs)$/u.test(entry.name)
            || /\.(test|spec)\./u.test(entry.name)
            || /translations|Copy/u.test(entry.name)
          ) {
            continue
          }
          const code = fs.readFileSync(fullPath, 'utf8')
          const sf = ts.createSourceFile(
            fullPath,
            code,
            ts.ScriptTarget.Latest,
            true,
            entry.name.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
          )
          const varMap = new Map<string, ts.Node[]>()
          const translatorNames = new Set<string>(['translatePluginText'])
          ts.forEachChild(sf, function collect(node) {
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
              if (['t', 'tr', 'uiText', 'pluginText', 'text'].includes(node.name.text)) {
                translatorNames.add(node.name.text)
              } else {
                varMap.set(node.name.text, [...(varMap.get(node.name.text) ?? []), node.initializer])
              }
            } else if (
              ts.isFunctionDeclaration(node)
              && node.name
              && ['t', 'tr', 'uiText', 'pluginText', 'text'].includes(node.name.text)
            ) {
              translatorNames.add(node.name.text)
            }
            ts.forEachChild(node, collect)
          })
          ts.forEachChild(sf, function check(node) {
            if (
              ts.isCallExpression(node)
              && ts.isIdentifier(node.expression)
              && translatorNames.has(node.expression.text)
            ) {
              const argIdx = node.expression.text === 'translatePluginText' ? 1 : 0
              const arg = node.arguments[argIdx]
              if (arg) {
                for (const literal of extractCjkLiteralsFromAst(arg, varMap)) {
                  if (!(literal in englishMap)) {
                    unmapped.push(`${pluginName}/${path.relative(dir, fullPath)}: ${JSON.stringify(literal)}`)
                  }
                }
              }
            }
            ts.forEachChild(node, check)
          })
        }
      }
      walkPluginDir(dir)
    }

    const secretaryUiDir = path.join(repoRoot, 'plugins/secretary/ui')
    const secretaryEn = JSON.parse(
      fs.readFileSync(path.join(secretaryUiDir, 'i18n/en-US.json'), 'utf8'),
    ) as Record<string, string>
    for (const entry of fs.readdirSync(secretaryUiDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue
      const fullPath = path.join(secretaryUiDir, entry.name)
      const code = fs.readFileSync(fullPath, 'utf8')
      const sf = ts.createSourceFile(fullPath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
      ts.forEachChild(sf, function visit(node) {
        if (
          ts.isCallExpression(node)
          && ts.isIdentifier(node.expression)
          && node.expression.text === 't'
          && node.arguments.length >= 2
        ) {
          const [zhArg, enArg] = node.arguments
          if (
            zhArg
            && enArg
            && (ts.isStringLiteral(zhArg) || ts.isNoSubstitutionTemplateLiteral(zhArg))
            && (ts.isStringLiteral(enArg) || ts.isNoSubstitutionTemplateLiteral(enArg))
            && CJK_RE.test(zhArg.text)
            && !(zhArg.text in secretaryEn)
          ) {
            unmapped.push(`secretary/${entry.name}: ${JSON.stringify(zhArg.text)}`)
          }
        }
        ts.forEachChild(node, visit)
      })
    }

    expect(unmapped).toEqual([])
  })
})

function extractCjkLiteralsFromAst(
  node: ts.Node | undefined,
  varMap: ReadonlyMap<string, readonly ts.Node[]>,
  visited = new Set<ts.Node | string>(),
  depth = 0,
): string[] {
  const out: string[] = []
  if (!node || depth > 8 || visited.has(node)) return out
  visited.add(node)

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    if (CJK_RE.test(node.text)) out.push(node.text)
    return out
  }
  if (ts.isIdentifier(node)) {
    const key = `id:${node.text}`
    if (!visited.has(key) && varMap.has(node.text)) {
      const next = new Set(visited)
      next.add(key)
      for (const initNode of varMap.get(node.text) ?? []) {
        out.push(...extractCjkLiteralsFromAst(initNode, varMap, next, depth + 1))
      }
    }
    return out
  }
  if (ts.isElementAccessExpression(node)) {
    out.push(...extractCjkLiteralsFromAst(node.expression, varMap, visited, depth + 1))
    return out
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const key = `prop:${node.expression.text}.${node.name.text}`
    if (!visited.has(key) && varMap.has(node.expression.text)) {
      const next = new Set(visited)
      next.add(key)
      for (const initNode of varMap.get(node.expression.text) ?? []) {
        let target: ts.Node = initNode
        while (ts.isAsExpression(target) || ts.isParenthesizedExpression(target) || ts.isSatisfiesExpression(target)) {
          target = target.expression
        }
        if (ts.isObjectLiteralExpression(target)) {
          for (const prop of target.properties) {
            if (
              ts.isPropertyAssignment(prop)
              && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
              && prop.name.text === node.name.text
            ) {
              out.push(...extractCjkLiteralsFromAst(prop.initializer, varMap, next, depth + 1))
            }
          }
        }
      }
      return out
    }
  }
  ts.forEachChild(node, (child) => {
    out.push(...extractCjkLiteralsFromAst(child, varMap, visited, depth + 1))
  })
  return out
}

function readObjectLiteralPairsFromTsFile(filePath: string, variableName?: string): Map<string, string> {
  const code = fs.readFileSync(filePath, 'utf8')
  const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const pairs = new Map<string, string>()
  ts.forEachChild(sf, function visit(node) {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && (!variableName || node.name.text === variableName)
      && node.initializer
      && ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (
          ts.isPropertyAssignment(prop)
          && (ts.isStringLiteral(prop.name) || ts.isIdentifier(prop.name))
          && (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer))
        ) {
          pairs.set(prop.name.text, prop.initializer.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  })
  return pairs
}

const RENDERER_HOOK_NAMES = [
  'usePrototypeText',
  'usePermissionUiText',
  'useBrowserServiceText',
  'useAgentToolsText',
  'useAuxiliaryText',
  'useAgentUsageText',
] as const
type RendererHookName = (typeof RENDERER_HOOK_NAMES)[number]

function collectBindingIdentifiers(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingIdentifiers(el.name, out)
  }
}

describe('Renderer sourceText localization coverage guard', () => {
  const repoRoot = process.cwd()
  const srcRoot = path.resolve(repoRoot, 'src')
  const auxiliaryPairs = readObjectLiteralPairsFromTsFile(
    path.join(srcRoot, 'features/agent/auxiliaryRoutingText.ts'),
    'english',
  )
  const agentUsagePairs = new Map<string, string>([
    ...readObjectLiteralPairsFromTsFile(path.join(srcRoot, 'features/agent/usageAnalysisMessages.ts')),
    ...readObjectLiteralPairsFromTsFile(path.join(srcRoot, 'features/agent/usageDetailMessages.ts')),
    ...readObjectLiteralPairsFromTsFile(path.join(srcRoot, 'features/agent/useAgentUsageText.ts'), 'english'),
  ])

  const baseZhSources = new Set<string>(
    Object.values(ZH_CN_MESSAGES).filter((value): value is string => typeof value === 'string'),
  )
  const hookKnownSources: Readonly<Record<RendererHookName, ReadonlySet<string>>> = {
    usePrototypeText: baseZhSources,
    usePermissionUiText: new Set([
      ...baseZhSources,
      ...Object.values(PERMISSION_UI_MESSAGES).map(([, zh]) => zh),
      ...Object.values(APPROVAL_USAGE_UI_MESSAGES).map(([, zh]) => zh),
    ]),
    useBrowserServiceText: new Set([
      ...baseZhSources,
      ...Object.values(BROWSER_SERVICE_COPY).map(([zh]) => zh),
    ]),
    useAgentToolsText: new Set([
      ...baseZhSources,
      ...Object.keys(AGENT_TOOLS_ENGLISH),
    ]),
    useAuxiliaryText: new Set([
      ...baseZhSources,
      ...auxiliaryPairs.keys(),
    ]),
    useAgentUsageText: new Set([
      ...baseZhSources,
      ...agentUsagePairs.keys(),
    ]),
  }

  it('ensures every CJK literal passed to Renderer translation hooks in src/ is backed by that hook’s catalog', () => {
    const unmapped: string[] = []

    function walkDir(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walkDir(fullPath)
          continue
        }
        if (!/\.(ts|tsx)$/u.test(entry.name) || /\.(test|spec)\.(ts|tsx)$/u.test(entry.name)) {
          continue
        }
        const sourceCode = fs.readFileSync(fullPath, 'utf8')
        if (!RENDERER_HOOK_NAMES.some((hook) => sourceCode.includes(hook))) {
          continue
        }

        const sf = ts.createSourceFile(
          fullPath,
          sourceCode,
          ts.ScriptTarget.Latest,
          true,
          entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        )

        const importedHooks = new Map<string, RendererHookName>()
        for (const hook of RENDERER_HOOK_NAMES) importedHooks.set(hook, hook)
        ts.forEachChild(sf, (node) => {
          if (
            ts.isImportDeclaration(node)
            && node.importClause?.namedBindings
            && ts.isNamedImports(node.importClause.namedBindings)
          ) {
            for (const spec of node.importClause.namedBindings.elements) {
              const exportedName = (spec.propertyName ?? spec.name).text as RendererHookName
              const localName = spec.name.text
              if ((RENDERER_HOOK_NAMES as readonly string[]).includes(exportedName)) {
                importedHooks.set(localName, exportedName)
              } else {
                importedHooks.delete(localName)
              }
            }
          }
        })

        interface ScopeState {
          readonly fnHooks: Map<string, { readonly hook: RendererHookName; readonly argIdx: number }>
          readonly varMap: Map<string, ts.Node[]>
        }

        function scanScope(rootNode: ts.Node, parent: ScopeState) {
          const fnHooks = new Map(parent.fnHooks)
          const varMap = new Map(parent.varMap)

          if (ts.isFunctionLike(rootNode)) {
            const paramNames = new Set<string>()
            for (const param of rootNode.parameters) collectBindingIdentifiers(param.name, paramNames)
            for (const name of paramNames) {
              fnHooks.delete(name)
              varMap.delete(name)
            }
          }

          // Bind tuple array `.map(([label]) => ...)` elements in this block/function scope
          if (
            (ts.isArrowFunction(rootNode) || ts.isFunctionExpression(rootNode))
            && rootNode.parameters[0]
            && ts.isArrayBindingPattern(rootNode.parameters[0].name)
            && rootNode.parent
            && ts.isCallExpression(rootNode.parent)
            && ts.isPropertyAccessExpression(rootNode.parent.expression)
            && ['map', 'flatMap', 'forEach'].includes(rootNode.parent.expression.name.text)
          ) {
            let arrTarget: ts.Node = rootNode.parent.expression.expression
            while (ts.isAsExpression(arrTarget) || ts.isParenthesizedExpression(arrTarget)) {
              arrTarget = arrTarget.expression
            }
            if (ts.isArrayLiteralExpression(arrTarget)) {
              rootNode.parameters[0].name.elements.forEach((el, idx) => {
                if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
                  const tupleItems: ts.Node[] = []
                  for (const row of arrTarget.elements) {
                    let tup: ts.Node = row
                    while (ts.isAsExpression(tup) || ts.isParenthesizedExpression(tup)) tup = tup.expression
                    if (ts.isArrayLiteralExpression(tup) && tup.elements[idx]) {
                      tupleItems.push(tup.elements[idx]!)
                    }
                  }
                  if (tupleItems.length > 0) varMap.set(el.name.text, tupleItems)
                }
              })
            }
          }

          // Collect direct declarations inside this scope (without descending into nested functions yet)
          function collectDirectDecls(node: ts.Node) {
            if (node !== rootNode && ts.isFunctionLike(node)) return
            if (ts.isVariableDeclaration(node)) {
              if (ts.isIdentifier(node.name)) {
                const name = node.name.text
                if (
                  node.initializer
                  && ts.isCallExpression(node.initializer)
                  && ts.isIdentifier(node.initializer.expression)
                  && importedHooks.has(node.initializer.expression.text)
                ) {
                  fnHooks.set(name, {
                    hook: importedHooks.get(node.initializer.expression.text)!,
                    argIdx: 0,
                  })
                } else {
                  fnHooks.delete(name)
                  if (node.initializer) {
                    varMap.set(name, [node.initializer])
                  } else {
                    varMap.delete(name)
                  }
                }
              } else {
                const bound = new Set<string>()
                collectBindingIdentifiers(node.name, bound)
                for (const b of bound) {
                  fnHooks.delete(b)
                  varMap.delete(b)
                }
              }
            }
            ts.forEachChild(node, collectDirectDecls)
          }
          collectDirectDecls(rootNode)

          // Detect local helper functions in this scope that forward one of their parameters directly to fnHooks
          function collectWrapperHelpers(node: ts.Node) {
            if (node !== rootNode && ts.isFunctionLike(node)) return
            let helperName: string | null = null
            let helperFn: ts.FunctionLikeDeclaration | null = null
            if (
              ts.isVariableDeclaration(node)
              && ts.isIdentifier(node.name)
              && node.initializer
              && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
            ) {
              helperName = node.name.text
              helperFn = node.initializer
            } else if (ts.isFunctionDeclaration(node) && node.name) {
              helperName = node.name.text
              helperFn = node
            }
            if (helperName && helperFn && !fnHooks.has(helperName) && helperFn.body) {
              const paramIndex = new Map<string, number>()
              helperFn.parameters.forEach((p, idx) => {
                if (ts.isIdentifier(p.name)) paramIndex.set(p.name.text, idx)
              })
              if (paramIndex.size > 0) {
                ts.forEachChild(helperFn.body, function inspectHelper(b) {
                  if (
                    ts.isCallExpression(b)
                    && ts.isIdentifier(b.expression)
                    && fnHooks.has(b.expression.text)
                  ) {
                    const target = fnHooks.get(b.expression.text)!
                    const arg = b.arguments[target.argIdx]
                    if (arg && ts.isIdentifier(arg) && paramIndex.has(arg.text)) {
                      fnHooks.set(helperName!, { hook: target.hook, argIdx: paramIndex.get(arg.text)! })
                    }
                  }
                  ts.forEachChild(b, inspectHelper)
                })
              }
            }
            ts.forEachChild(node, collectWrapperHelpers)
          }
          collectWrapperHelpers(rootNode)

          // Check calls in this scope and recurse into nested functions
          function visitBody(node: ts.Node) {
            if (node !== rootNode && ts.isFunctionLike(node)) {
              scanScope(node, { fnHooks, varMap })
              return
            }
            if (
              ts.isCallExpression(node)
              && ts.isIdentifier(node.expression)
              && fnHooks.has(node.expression.text)
            ) {
              const { hook, argIdx } = fnHooks.get(node.expression.text)!
              const targetArg = node.arguments[argIdx]
              if (targetArg) {
                const knownSet = hookKnownSources[hook]
                for (const text of extractCjkLiteralsFromAst(targetArg, varMap)) {
                  if (!knownSet.has(text)) {
                    unmapped.push(`${path.relative(srcRoot, fullPath)} (${hook}): ${JSON.stringify(text)}`)
                  }
                }
              }
            }
            ts.forEachChild(node, visitBody)
          }
          visitBody(rootNode)
        }

        scanScope(sf, { fnHooks: new Map(), varMap: new Map() })
      }
    }

    walkDir(srcRoot)
    expect(unmapped).toEqual([])
  })

  it('keeps complete 11-locale sourceOverrides coverage for deferred Renderer copy', async () => {
    const lazyAppLocales: readonly AppLocale[] = [
      'zh-TW',
      'ja-JP',
      'ko-KR',
      'fr-FR',
      'de-DE',
      'es-ES',
      'ru-RU',
      'pt-BR',
      'it-IT',
    ]
    await Promise.all(lazyAppLocales.map((locale) => ensureLocaleMessagesLoaded(locale)))

    const deferredPairs = new Map<string, string>()
    for (const [en, zh] of Object.values(PERMISSION_UI_MESSAGES)) deferredPairs.set(zh, en)
    for (const [en, zh] of Object.values(APPROVAL_USAGE_UI_MESSAGES)) deferredPairs.set(zh, en)
    for (const [zh, en] of Object.values(BROWSER_SERVICE_COPY)) deferredPairs.set(zh, en)
    for (const [zh, en] of Object.entries(AGENT_TOOLS_ENGLISH)) deferredPairs.set(zh, en)
    for (const [zh, en] of auxiliaryPairs) deferredPairs.set(zh, en)
    for (const [zh, en] of agentUsagePairs) deferredPairs.set(zh, en)

    // Also include inline `useDiscoveryText()` pairs in src/
    function collectDiscovery(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          collectDiscovery(fullPath)
          continue
        }
        if (!/\.(ts|tsx)$/u.test(entry.name) || /\.(test|spec)\.(ts|tsx)$/u.test(entry.name)) continue
        const code = fs.readFileSync(fullPath, 'utf8')
        if (!code.includes('useDiscoveryText')) continue
        const sf = ts.createSourceFile(
          fullPath,
          code,
          ts.ScriptTarget.Latest,
          true,
          entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
        )
        const fnNames = new Set<string>()
        ts.forEachChild(sf, function collect(node) {
          if (
            ts.isVariableDeclaration(node)
            && ts.isIdentifier(node.name)
            && node.initializer
            && ts.isCallExpression(node.initializer)
            && ts.isIdentifier(node.initializer.expression)
            && node.initializer.expression.text === 'useDiscoveryText'
          ) {
            fnNames.add(node.name.text)
          }
          ts.forEachChild(node, collect)
        })
        ts.forEachChild(sf, function visit(node) {
          if (
            ts.isCallExpression(node)
            && ts.isIdentifier(node.expression)
            && fnNames.has(node.expression.text)
            && node.arguments.length >= 2
          ) {
            const [zhArg, enArg] = node.arguments
            if (
              zhArg
              && enArg
              && (ts.isStringLiteral(zhArg) || ts.isNoSubstitutionTemplateLiteral(zhArg))
              && (ts.isStringLiteral(enArg) || ts.isNoSubstitutionTemplateLiteral(enArg))
            ) {
              deferredPairs.set(zhArg.text, enArg.text)
            }
          }
          ts.forEachChild(node, visit)
        })
      }
    }
    collectDiscovery(srcRoot)

    const missingOverrides: string[] = []
    for (const [zhSource, enTemplate] of deferredPairs) {
      if (baseZhSources.has(zhSource)) continue
      const expectedPh = extractPlaceholders(enTemplate)
      for (const locale of lazyAppLocales) {
        const override = getLocaleSourceOverride(locale, zhSource)
        if (!override) {
          missingOverrides.push(`${locale}: missing override for ${JSON.stringify(zhSource)}`)
          continue
        }
        expect(extractPlaceholders(override), `${locale}:${zhSource}`).toEqual(expectedPh)
        expect(findCorruptedCodePoint(override), `${locale}:${zhSource}`).toBeNull()
      }
    }
    expect(missingOverrides).toEqual([])
  })

  it('guards bundled extensions with ui/i18n catalogs across all 10 non-zh-CN locales', () => {
    const repoRoot = process.cwd()
    const extensionTargets = ['design'] as const
    const nonBaseLocales: readonly PluginLocale[] = ['en-US', ...LAZY_PLUGIN_LOCALES]
    const unmapped: string[] = []

    for (const extName of extensionTargets) {
      const extRoot = path.join(repoRoot, 'extensions', extName)
      const enJsonPath = path.join(extRoot, 'ui/i18n/en-US.json')
      if (!fs.existsSync(enJsonPath)) continue

      const manifestPath = path.join(extRoot, 'plugin.json')
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
        extensions?: { 'com.hongbaoshu'?: { i18n?: Record<string, Record<string, string>> } }
      }
      const manifestI18n = manifest.extensions?.['com.hongbaoshu']?.i18n ?? {}
      const manifestEnKeys = Object.keys(manifestI18n['en-US'] ?? {}).sort()
      expect(manifestEnKeys.length, `${extName}:plugin.json en-US keys`).toBeGreaterThan(0)
      for (const locale of nonBaseLocales) {
        const table = manifestI18n[locale]
        expect(table, `${extName}:plugin.json missing ${locale}`).toBeDefined()
        expect(Object.keys(table ?? {}).sort(), `${extName}:plugin.json ${locale} keys`).toEqual(manifestEnKeys)
        for (const [k, v] of Object.entries(table ?? {})) {
          expect(typeof v === 'string' && v.length > 0, `${extName}:plugin.json ${locale}:${k}`).toBe(true)
          expect(findCorruptedCodePoint(v), `${extName}:plugin.json ${locale}:${k}`).toBeNull()
        }
      }

      const enCatalog = JSON.parse(fs.readFileSync(enJsonPath, 'utf8')) as Record<string, string>
      const sourceKeys = Object.keys(enCatalog)
      expect(sourceKeys.length, `${extName}:ui/i18n/en-US.json`).toBeGreaterThan(0)

      for (const locale of LAZY_PLUGIN_LOCALES) {
        const jsonPath = path.join(extRoot, 'ui/i18n', `${locale}.json`)
        expect(fs.existsSync(jsonPath), `${extName}:${locale} file exists`).toBe(true)
        const catalog = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, string>
        expect(Object.keys(catalog).length, `${extName}:${locale} key count`).toBe(sourceKeys.length)
        for (const key of sourceKeys) {
          const val = catalog[key]
          expect(typeof val === 'string' && val.length > 0, `${extName}:${locale}:${key}`).toBe(true)
          expect(extractPlaceholders(val!), `${extName}:${locale}:${key} placeholders`).toEqual(
            extractPlaceholders(enCatalog[key]!),
          )
          expect(findCorruptedCodePoint(val!), `${extName}:${locale}:${key} codepoints`).toBeNull()
        }
      }

      const uiSrcDir = path.join(extRoot, 'ui/src')
      function walkExtUi(currentDir: string) {
        for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
          const fullPath = path.join(currentDir, entry.name)
          if (entry.isDirectory()) {
            walkExtUi(fullPath)
            continue
          }
          if (!/\.ts$/u.test(entry.name) || /\.(test|spec)\.ts$/u.test(entry.name) || entry.name === 'translations.ts') {
            continue
          }
          const code = fs.readFileSync(fullPath, 'utf8')
          const sf = ts.createSourceFile(fullPath, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
          const varMap = new Map<string, ts.Node[]>()
          ts.forEachChild(sf, function collect(node) {
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && node.name.text !== 't') {
              varMap.set(node.name.text, [...(varMap.get(node.name.text) ?? []), node.initializer])
            }
            ts.forEachChild(node, collect)
          })
          ts.forEachChild(sf, function check(node) {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
              const arg = node.arguments[0]
              if (arg) {
                for (const literal of extractCjkLiteralsFromAst(arg, varMap)) {
                  if (!(literal in enCatalog)) {
                    unmapped.push(`${extName}/${path.relative(uiSrcDir, fullPath)}: ${JSON.stringify(literal)}`)
                  }
                }
              }
            }
            ts.forEachChild(node, check)
          })
        }
      }
      walkExtUi(uiSrcDir)
    }

    expect(unmapped).toEqual([])
  })

  it('prevents zh-TW duplicate-word stutter regressions across the catalog', async () => {
    await ensureLocaleMessagesLoaded('zh-TW')
    const translateTw = createTranslator('zh-TW')
    const stutters: string[] = []
    for (const key of Object.keys(ZH_CN_MESSAGES)) {
      const val = translateTw(key as never)
      if (val.includes('系統系統')) {
        stutters.push(`${key}: ${JSON.stringify(val)}`)
      }
    }
    expect(stutters).toEqual([])
  })
})
