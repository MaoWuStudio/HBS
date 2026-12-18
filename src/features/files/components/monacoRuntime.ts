// SPDX-License-Identifier: MPL-2.0
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import jsonWorker from 'monaco-editor/languages/features/json/json.worker.js?worker'
import cssWorker from 'monaco-editor/languages/features/css/css.worker.js?worker'
import htmlWorker from 'monaco-editor/languages/features/html/html.worker.js?worker'
import tsWorker from 'monaco-editor/languages/features/typescript/ts.worker.js?worker'
import 'monaco-editor/languages/definitions/register.all'
import 'monaco-editor/languages/features/register.all'
import markdownGrammarSource from './grammars/markdown.tmLanguage.json?raw'
import { pickPreferredTextMateScope } from './markdownTokenScopes'
import onigWasmUrl from 'vscode-oniguruma/release/onig.wasm?url'
import { createOnigScanner, createOnigString, loadWASM } from 'vscode-oniguruma'
import { INITIAL, Registry, parseRawGrammar, type IGrammar, type StateStack } from 'vscode-textmate'
import type { ResolvedThemePreset } from '@shared/app/productBootstrap'

type MonacoApi = typeof import('monaco-editor')
type MonacoIState = import('monaco-editor').languages.IState
type MonacoIToken = import('monaco-editor').languages.IToken
type MonacoTokensProvider = import('monaco-editor').languages.TokensProvider

let environmentConfigured = false
let markdownTokenizerRegistrationPromise: Promise<void> | null = null

const MARKDOWN_LANGUAGE_ID = 'markdown'
const MARKDOWN_TEXTMATE_SCOPE = 'text.html.markdown'

class TextMateLineState implements MonacoIState {
  constructor(readonly stack: StateStack = INITIAL) {}

  clone(): MonacoIState {
    return new TextMateLineState(this.stack)
  }

  equals(other: MonacoIState): boolean {
    return other instanceof TextMateLineState && this.stack.equals(other.stack)
  }
}

function toMonacoColor(value: string) {
  const normalized = value.trim()
  if (!normalized) {
    return '#000000'
  }

  if (normalized.startsWith('#')) {
    return normalized
  }

  const match = normalized.match(/rgba?\(([^)]+)\)/i)
  if (!match) {
    return normalized
  }

  const [red, green, blue, alpha] = match[1]
    .split(',')
    .map((part) => part.trim())

  const toHex = (channel: string) => {
    const valueAsNumber = Number(channel)
    const safeValue = Number.isFinite(valueAsNumber) ? Math.max(0, Math.min(255, Math.round(valueAsNumber))) : 0
    return safeValue.toString(16).padStart(2, '0')
  }

  const rgb = `${toHex(red)}${toHex(green)}${toHex(blue)}`
  if (typeof alpha === 'undefined') {
    return `#${rgb}`
  }

  const alphaValue = Number(alpha)
  const safeAlpha = Number.isFinite(alphaValue) ? Math.max(0, Math.min(1, alphaValue)) : 1
  return `#${rgb}${Math.round(safeAlpha * 255).toString(16).padStart(2, '0')}`
}

function getThemeCssVar(name: string) {
  return toMonacoColor(getComputedStyle(document.documentElement).getPropertyValue(name))
}

function getMonacoThemeName(themePreset: ResolvedThemePreset) {
  return `hongbaoshu-${themePreset}`
}

function createMarkdownTokensProvider(grammar: IGrammar): MonacoTokensProvider {
  return {
    getInitialState() {
      return new TextMateLineState()
    },
    tokenize(line, state) {
      const currentState = state instanceof TextMateLineState ? state : new TextMateLineState()
      const result = grammar.tokenizeLine(line, currentState.stack)
      const tokens: MonacoIToken[] = result.tokens.map((token) => ({
        startIndex: token.startIndex,
        scopes: pickPreferredTextMateScope(token.scopes),
      }))

      return {
        tokens,
        endState: new TextMateLineState(result.ruleStack),
      }
    },
  }
}

export async function ensureWorkbenchTextmateTokenization(monaco: MonacoApi) {
  if (markdownTokenizerRegistrationPromise) {
    return markdownTokenizerRegistrationPromise
  }

  markdownTokenizerRegistrationPromise = (async () => {
    if (!monaco.languages.getLanguages().some((language) => language.id === MARKDOWN_LANGUAGE_ID)) {
      monaco.languages.register({ id: MARKDOWN_LANGUAGE_ID })
    }

    const onigWasmResponse = await fetch(onigWasmUrl)
    await loadWASM(onigWasmResponse)

    const registry = new Registry({
      onigLib: Promise.resolve({
        createOnigScanner,
        createOnigString,
      }),
      loadGrammar: async (scopeName) => {
        if (scopeName !== MARKDOWN_TEXTMATE_SCOPE) {
          return null
        }

        return parseRawGrammar(markdownGrammarSource, 'markdown.tmLanguage.json')
      },
    })

    const grammar = await registry.loadGrammar(MARKDOWN_TEXTMATE_SCOPE)
    if (!grammar) {
      throw new Error('Failed to load VS Code markdown grammar')
    }

    monaco.languages.setTokensProvider(MARKDOWN_LANGUAGE_ID, createMarkdownTokensProvider(grammar))
  })().catch((error) => {
    markdownTokenizerRegistrationPromise = null
    throw error
  })

  return markdownTokenizerRegistrationPromise
}

export function configureMonacoEnvironment() {
  if (environmentConfigured || typeof self === 'undefined') {
    return
  }

  ;(self as typeof self & {
    MonacoEnvironment?: {
      getWorker: (_moduleId: string, label: string) => Worker
    }
  }).MonacoEnvironment = {
    getWorker(_, label) {
      switch (label) {
        case 'json':
          return new jsonWorker()
        case 'css':
        case 'scss':
        case 'less':
          return new cssWorker()
        case 'html':
        case 'handlebars':
        case 'razor':
          return new htmlWorker()
        case 'typescript':
        case 'javascript':
          return new tsWorker()
        default:
          return new editorWorker()
      }
    },
  }

  environmentConfigured = true
}

export function defineWorkbenchMonacoTheme(monaco: MonacoApi, themePreset: ResolvedThemePreset) {
  const themeName = getMonacoThemeName(themePreset)
  const base = themePreset === 'dark' ? 'vs-dark' : 'vs'

  monaco.editor.defineTheme(themeName, {
    base,
    inherit: true,
    rules: [
      { token: '', foreground: getThemeCssVar('--file-viewer-code-token-default').slice(1) },
      { token: 'comment', foreground: getThemeCssVar('--file-viewer-code-token-comment').slice(1) },
      { token: 'string', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'number', foreground: getThemeCssVar('--file-viewer-code-token-number').slice(1) },
      { token: 'keyword', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1) },
      { token: 'type', foreground: getThemeCssVar('--file-viewer-code-token-type').slice(1) },
      { token: 'delimiter', foreground: getThemeCssVar('--file-viewer-code-token-default').slice(1) },
      { token: 'identifier', foreground: getThemeCssVar('--file-viewer-code-token-property').slice(1) },
      { token: 'variable', foreground: getThemeCssVar('--file-viewer-code-token-variable').slice(1) },
      { token: 'tag', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1) },
      { token: 'attribute.name', foreground: getThemeCssVar('--file-viewer-code-token-property').slice(1) },
      { token: 'attribute.value', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'markup.quote.markdown', foreground: getThemeCssVar('--file-viewer-code-token-markdown-quote').slice(1) },
      { token: 'punctuation.definition.quote.begin.markdown', foreground: getThemeCssVar('--file-viewer-code-token-markdown-quote').slice(1) },
      { token: 'markup.heading.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.1.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.2.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.3.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.4.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.5.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'heading.6.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1), fontStyle: 'bold' },
      { token: 'punctuation.definition.heading.markdown', foreground: getThemeCssVar('--file-viewer-code-token-keyword').slice(1) },
      { token: 'markup.list.unnumbered.markdown', foreground: getThemeCssVar('--file-viewer-code-token-variable').slice(1) },
      { token: 'markup.list.numbered.markdown', foreground: getThemeCssVar('--file-viewer-code-token-variable').slice(1) },
      { token: 'punctuation.definition.list.begin.markdown', foreground: getThemeCssVar('--file-viewer-code-token-variable').slice(1) },
      { token: 'markup.inline.raw.string.markdown', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'punctuation.definition.raw.markdown', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'markup.bold.markdown', fontStyle: 'bold' },
      { token: 'markup.italic.markdown', fontStyle: 'italic' },
      { token: 'markup.strikethrough.markdown', fontStyle: 'strikethrough' },
      { token: 'markup.underline.link.markdown', foreground: getThemeCssVar('--accent').slice(1), fontStyle: 'underline' },
      { token: 'markup.underline.link.image.markdown', foreground: getThemeCssVar('--accent').slice(1), fontStyle: 'underline' },
      { token: 'punctuation.definition.link.markdown', foreground: getThemeCssVar('--accent').slice(1) },
      { token: 'string.other.link.title.markdown', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'string.other.link.description.title.markdown', foreground: getThemeCssVar('--file-viewer-code-token-string').slice(1) },
      { token: 'markup.fenced_code.block.markdown', foreground: getThemeCssVar('--file-viewer-code-token-comment').slice(1) },
      { token: 'fenced_code.block.language.markdown', foreground: getThemeCssVar('--file-viewer-code-token-property').slice(1) },
    ],
    colors: {
      'editor.background': getThemeCssVar('--file-viewer-code-bg'),
      'editor.foreground': getThemeCssVar('--file-viewer-code-token-default'),
      'editorLineNumber.foreground': getThemeCssVar('--file-viewer-code-line-number'),
      'editorLineNumber.activeForeground': getThemeCssVar('--file-viewer-code-line-number-active'),
      'editor.lineHighlightBackground': getThemeCssVar('--file-viewer-code-line-hover'),
      'editorGutter.background': getThemeCssVar('--file-viewer-code-gutter-bg'),
      'editorIndentGuide.background1': getThemeCssVar('--file-viewer-code-indent-guide'),
      'editorIndentGuide.activeBackground1': getThemeCssVar('--file-viewer-code-line-highlight-border'),
      'editor.selectionBackground': getThemeCssVar('--accent-subtle'),
      'editor.inactiveSelectionBackground': getThemeCssVar('--accent-light'),
      'editorWhitespace.foreground': getThemeCssVar('--file-viewer-code-indent-guide'),
      'editorOverviewRuler.border': getThemeCssVar('--file-viewer-code-gutter-border'),
      'scrollbar.shadow': '#00000000',
      'scrollbarSlider.background': getThemeCssVar('--file-viewer-meta-bg'),
      'scrollbarSlider.hoverBackground': getThemeCssVar('--bg-hover'),
      'scrollbarSlider.activeBackground': getThemeCssVar('--accent-subtle'),
      'minimap.background': getThemeCssVar('--file-viewer-code-bg'),
      'minimapSlider.background': getThemeCssVar('--file-viewer-meta-bg'),
      'minimapSlider.hoverBackground': getThemeCssVar('--bg-hover'),
      'minimapSlider.activeBackground': getThemeCssVar('--accent-subtle'),
      'minimap.selectionHighlight': getThemeCssVar('--accent-subtle'),
      'minimap.findMatchHighlight': getThemeCssVar('--accent'),
      'minimapGutter.addedBackground': getThemeCssVar('--success'),
      'minimapGutter.modifiedBackground': getThemeCssVar('--warning'),
      'minimapGutter.deletedBackground': getThemeCssVar('--error'),
    },
  })

  return themeName
}
