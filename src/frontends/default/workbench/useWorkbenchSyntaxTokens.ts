// SPDX-License-Identifier: MPL-2.0
import { useEffect, useMemo, useState } from 'react'

export interface WorkbenchSyntaxToken { c: string; s: string }

/** Token colors follow the prototype palette; the existing Monaco grammars parse the source. */
export function useWorkbenchSyntaxTokens(content: string, path: string, visible: boolean) {
  const plain = useMemo(() => content.split(/\r?\n/u).map((line) => [{ c: 'var(--text-primary)', s: line }]), [content])
  const [result, setResult] = useState<{ content: string; path: string; lines: WorkbenchSyntaxToken[][] } | null>(null)
  useEffect(() => {
    if (!visible || !content || !path || result?.content === content && result.path === path) return
    let disposed = false
    void Promise.all([import('monaco-editor'), import('@/features/files/components/monacoRuntime')]).then(async ([monaco, runtime]) => {
      if (disposed) return
      runtime.configureMonacoEnvironment()
      const name = path.split(/[\\/]/u).pop() ?? path
      const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : ''
      const language = monaco.languages.getLanguages().find((item) => item.extensions?.includes(extension) || item.filenames?.includes(name))?.id ?? 'plaintext'
      await monaco.editor.colorize(content, language, { tabSize: 2 })
      if (disposed) return
      const tokenized = monaco.editor.tokenize(content, language)
      const lines = content.split(/\r?\n/u).map((line, index) => {
        const tokens = tokenized[index]
        return tokens?.length ? tokens.map((token, tokenIndex) => ({
          c: /comment/iu.test(token.type) ? 'var(--text-faint)' : /string/iu.test(token.type) ? 'var(--success)' : /keyword|tag/iu.test(token.type) ? 'var(--accent)' : /number/iu.test(token.type) ? 'var(--warning-text)' : 'var(--text-primary)',
          s: line.slice(token.offset, tokens[tokenIndex + 1]?.offset ?? line.length),
        })) : [{ c: 'var(--text-primary)', s: line }]
      })
      setResult({ content, path, lines })
    }).catch(() => { /* The original text remains available when a grammar is unavailable. */ })
    return () => { disposed = true }
  }, [content, path, visible, result])
  return result?.content === content && result.path === path ? result.lines : plain
}
