// SPDX-License-Identifier: MPL-2.0 AND Apache-2.0
// Modified by HBS. OpenAI Codex portions retain Apache-2.0, HBS changes use MPL-2.0.
// Upstream: codex-rs/shell-command/src/bash.rs.
// HBS ported the shell-word checks to TypeScript and uses web-tree-sitter for parsing.
// See third_party/openai-codex/ for the revision, LICENSE and NOTICE.
import { createRequire } from 'node:module'
import { Language, Parser, type Node } from 'web-tree-sitter'

const require = createRequire(
  typeof __filename === 'string' ? __filename : import.meta.url,
)

const WORD_ONLY_NAMED_KINDS = new Set([
  'program',
  'list',
  'pipeline',
  'command',
  'command_name',
  'word',
  'string',
  'string_content',
  'raw_string',
  'number',
  'concatenation',
])
const WORD_ONLY_PUNCTUATION = new Set(['&&', '||', ';', '|', '"', "'"])

export interface HbsBashAstAnalysis {
  readonly plainCommands?: readonly (readonly string[])[]
  readonly literalCommands: readonly (readonly string[])[]
}

let bashLanguagePromise: Promise<Language> | undefined

function loadBashLanguage(): Promise<Language> {
  if (!bashLanguagePromise) {
    bashLanguagePromise = (async () => {
      const runtimeWasmPath = require.resolve('web-tree-sitter/web-tree-sitter.wasm')
      const bashWasmPath = require.resolve('tree-sitter-bash/tree-sitter-bash.wasm')
      await Parser.init({ locateFile: () => runtimeWasmPath })
      return await Language.load(bashWasmPath)
    })()
  }
  return bashLanguagePromise
}

function children(node: Node): readonly Node[] {
  return node.children.filter((child): child is Node => child !== null)
}

function namedChildren(node: Node): readonly Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null)
}

function stripQuoted(text: string, quote: '"' | "'"): string | undefined {
  return text.startsWith(quote) && text.endsWith(quote)
    ? text.slice(1, -1)
    : undefined
}

function parseDoubleQuotedString(node: Node): string | undefined {
  if (node.type !== 'string') return undefined
  if (namedChildren(node).some((part) => part.type !== 'string_content')) return undefined
  const text = stripQuoted(node.text, '"')
  // Double quotes retain glob/brace literals, but the shell still removes
  // escapes for these characters. Source spelling is not runtime argv.
  return text === undefined || /\\[$`"\\\n]/u.test(text) ? undefined : text
}

function parseRawString(node: Node): string | undefined {
  return node.type === 'raw_string' ? stripQuoted(node.text, "'") : undefined
}

function parsePlainCommand(node: Node): readonly string[] | undefined {
  if (node.type !== 'command') return undefined
  const words: string[] = []
  for (const child of namedChildren(node)) {
    if (child.type === 'command_name') {
      const wordNode = child.namedChild(0)
      if (!wordNode || wordNode.type !== 'word' || !isLiteralWordOrNumber(wordNode)) return undefined
      words.push(wordNode.text)
      continue
    }
    if (child.type === 'word' || child.type === 'number') {
      if (!isLiteralWordOrNumber(child)) return undefined
      words.push(child.text)
      continue
    }
    if (child.type === 'string') {
      const parsed = parseDoubleQuotedString(child)
      if (parsed === undefined) return undefined
      words.push(parsed)
      continue
    }
    if (child.type === 'raw_string') {
      const parsed = parseRawString(child)
      if (parsed === undefined) return undefined
      words.push(parsed)
      continue
    }
    if (child.type === 'concatenation') {
      let concatenated = ''
      for (const part of namedChildren(child)) {
        if (part.type === 'word' || part.type === 'number') {
          if (!isLiteralWordOrNumber(part)) return undefined
          concatenated += part.text
        } else if (part.type === 'string') {
          const parsed = parseDoubleQuotedString(part)
          if (parsed === undefined) return undefined
          concatenated += parsed
        } else if (part.type === 'raw_string') {
          const parsed = parseRawString(part)
          if (parsed === undefined) return undefined
          concatenated += parsed
        } else {
          return undefined
        }
      }
      if (!concatenated) return undefined
      words.push(concatenated)
      continue
    }
    return undefined
  }
  return Object.freeze(words)
}

function parseWordOnlyCommands(root: Node): readonly (readonly string[])[] | undefined {
  if (root.hasError) return undefined
  const stack = [root]
  const commandNodes: Node[] = []
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.isNamed) {
      if (!WORD_ONLY_NAMED_KINDS.has(node.type)) return undefined
      if (node.type === 'command') commandNodes.push(node)
    } else if (
      (/[&;|]/u.test(node.type) && !WORD_ONLY_PUNCTUATION.has(node.type))
      || (!WORD_ONLY_PUNCTUATION.has(node.type) && node.type.trim() !== '')
    ) {
      return undefined
    }
    stack.push(...children(node))
  }
  commandNodes.sort((left, right) => left.startIndex - right.startIndex)
  const commands: (readonly string[])[] = []
  for (const node of commandNodes) {
    const parsed = parsePlainCommand(node)
    if (!parsed) return undefined
    commands.push(parsed)
  }
  return Object.freeze(commands)
}

function isLiteralWordOrNumber(node: Node): boolean {
  return (node.type === 'word' || node.type === 'number')
    && namedChildren(node).length === 0
    // tree-sitter can classify shell expansions and escapes as plain words.
    // Include Zsh equals expansion and extended glob syntax, as Codex does.
    && !node.text.startsWith('=')
    && !/[{}*?[\]\\~^#$`]/u.test(node.text)
}

function parseLiteralShellWord(node: Node): string | undefined {
  if (isLiteralWordOrNumber(node)) return node.text
  if (node.type === 'string') return parseDoubleQuotedString(node)
  if (node.type === 'raw_string') return parseRawString(node)
  if (node.type !== 'concatenation') return undefined
  let concatenated = ''
  for (const part of namedChildren(node)) {
    const parsed = parseLiteralShellWord(part)
    if (parsed === undefined) return undefined
    concatenated += parsed
  }
  return concatenated || undefined
}

function parseLiteralCommand(node: Node): readonly string[] | undefined {
  if (node.type !== 'command') return undefined
  const words: string[] = []
  let foundCommandName = false
  for (const child of namedChildren(node)) {
    if (child.type === 'command_name') {
      const commandName = child.namedChild(0)
      if (!commandName) return undefined
      const parsed = parseLiteralShellWord(commandName)
      if (parsed === undefined) return undefined
      words.push(parsed)
      foundCommandName = true
    } else if (foundCommandName) {
      const parsed = parseLiteralShellWord(child)
      if (parsed !== undefined) words.push(parsed)
    }
  }
  return foundCommandName ? Object.freeze(words) : undefined
}

function parseLiteralCommands(root: Node): readonly (readonly string[])[] | undefined {
  if (root.hasError) return undefined
  const commands: (readonly string[])[] = []
  const stack = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'command') {
      const parsed = parseLiteralCommand(node)
      if (parsed) commands.push(parsed)
    }
    stack.push(...namedChildren(node))
  }
  return Object.freeze(commands)
}

/** Literal argv for rules; nested command evidence for danger checks. */
export async function analyzeHbsBashAst(
  source: string,
): Promise<Readonly<HbsBashAstAnalysis> | undefined> {
  let parser: Parser | undefined
  let tree: ReturnType<Parser['parse']> = null
  try {
    const language = await loadBashLanguage()
    parser = new Parser()
    parser.setLanguage(language)
    tree = parser.parse(source)
    if (!tree || tree.rootNode.hasError) return undefined
    const literalCommands = parseLiteralCommands(tree.rootNode)
    if (!literalCommands) return undefined
    const plainCommands = parseWordOnlyCommands(tree.rootNode)
    return Object.freeze({
      ...(plainCommands ? { plainCommands } : {}),
      literalCommands,
    })
  } catch {
    return undefined
  } finally {
    tree?.delete()
    parser?.delete()
  }
}
