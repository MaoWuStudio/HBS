// SPDX-License-Identifier: MPL-2.0
import type { Root, RootContent, Text } from 'mdast'
import type { InlineMath } from 'mdast-util-math'
import type {} from 'remark-parse'
import type { Processor } from 'unified'
import type { Construct, State, Token } from 'micromark-util-types'
import type { CompileContext } from 'mdast-util-from-markdown'

declare module 'micromark-util-types' {
  interface TokenTypeMap { hbsInlineMath: 'hbsInlineMath'; hbsDisplayMath: 'hbsDisplayMath'; hbsHighlight: 'hbsHighlight' }
}

const CJK_LINK_DELIMITERS = ['（）', '【】', '「」', '『』', '《》', '〈〉']

function unmatchedLinkClosingOffset(value: string): number {
  const closing: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const pair = CJK_LINK_DELIMITERS.find(item => item[0] === value[index])
    if (pair) closing.push(pair[1])
    else if (CJK_LINK_DELIMITERS.some(item => item[1] === value[index])) {
      if (closing.pop() !== value[index]) return index
    }
  }
  return -1
}

/** Syntax extensions retain citation offsets and leave code and explicit link destinations intact. */
export function remarkMarkdownSyntax(this: Processor) {
  const data = this.data()
  const delimited = (opening: string, closing: string, type: 'hbsInlineMath' | 'hbsDisplayMath' | 'hbsHighlight'): Construct => ({
    name: type,
    tokenize(effects, ok, nok) {
      let open = 0, close = 0, length = 0, previous: number | null = null, escaped = false
      const start: State = code => {
        if (open === 0) effects.enter(type)
        if (code !== opening.charCodeAt(open)) return nok(code)
        effects.consume(code)
        open += 1
        return open === opening.length ? first : start
      }
      const first: State = code => {
        if (opening === '$' && (code === 36 || code === null || (code < 33 && code !== 0))) return nok(code)
        return inside(code)
      }
      const inside: State = code => {
        if (code === null) return nok(code)
        if (!escaped && code === closing.charCodeAt(0)) {
          if (opening === '$' && (previous === null || previous < 33)) return nok(code)
          effects.consume(code)
          close = 1
          return closing.length === 1 ? after : end
        }
        escaped = !escaped && code === 92
        previous = code
        length += 1
        effects.consume(code)
        return inside
      }
      const end: State = code => {
        if (code === closing.charCodeAt(close)) {
          effects.consume(code)
          close += 1
          return close === closing.length ? after : end
        }
        length += close
        close = 0
        return inside(code)
      }
      const after: State = code => {
        // Pandoc-style dollar flanking keeps currency such as "$5 and $10" as prose.
        if (length === 0 || (opening === '$' && code !== null && code >= 48 && code <= 57)) return nok(code)
        effects.exit(type)
        return ok(code)
      }
      return start
    },
  })
  ;(data.micromarkExtensions ??= []).push({ text: {
    36: delimited('$', '$', 'hbsInlineMath'),
    92: [delimited('\\(', '\\)', 'hbsInlineMath'), delimited('\\[', '\\]', 'hbsDisplayMath')],
    61: delimited('==', '==', 'hbsHighlight'),
  } })
  const math = function (this: CompileContext, token: Token) {
    const raw = this.sliceSerialize(token)
    const value = raw.slice(raw.startsWith('$') ? 1 : 2, raw.startsWith('$') ? -1 : -2)
    const node: InlineMath = { type: 'inlineMath', value, data: { hName: 'code', hProperties: { className: ['language-math', token.type === 'hbsDisplayMath' ? 'math-display' : 'math-inline'] }, hChildren: [{ type: 'text', value }] } }
    this.enter(node, token); this.exit(token)
  }
  // Parse-time transforms also run in the Markdown worker before its tree is cached.
  ;(data.fromMarkdownExtensions ??= []).push({ transforms: [tree => {
    const visit = (node: Root | RootContent) => {
      if (!('children' in node)) return
      const children = node.children as RootContent[]
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index]
        const text = child.type === 'link' && child.children.length === 1 && child.children[0].type === 'text' ? child.children[0] : undefined
        const source = text?.value
        // GFM's fallback creates positionless links. Explicit/angle links and escapes have longer source spans.
        const literal = !child.position || (child.position.start.offset !== undefined && child.position.end.offset !== undefined
          && child.position.end.offset - child.position.start.offset === source?.length)
        const boundary = source ? unmatchedLinkClosingOffset(source) : -1
        if (child.type === 'link' && source && text && literal && boundary > 0 && /^(?:https?:\/\/|www\.)/iu.test(source)
          && (child.url === source || child.url === `http://${source}`)) {
          const end = child.position?.end
          const start = child.position?.start
          const split = start ? { line: start.line, column: start.column + boundary, ...(start.offset === undefined ? {} : { offset: start.offset + boundary }) } : undefined
          const suffix: Text = { type: 'text', value: source.slice(boundary), ...(split && end ? { position: { start: split, end } } : {}) }
          child.url = child.url.slice(0, child.url.length - suffix.value.length)
          text.value = source.slice(0, boundary)
          if (split && child.position) child.position.end = split
          if (split && text.position) text.position.end = split
          children.splice(index + 1, 0, suffix)
          index += 1
        } else visit(child)
      }
    }
    visit(tree)
  }], enter: {
    hbsInlineMath: math, hbsDisplayMath: math,
    hbsHighlight(token) {
      const value = this.sliceSerialize(token).slice(2, -2)
      this.enter({ type: 'strong', children: [{ type: 'text', value }], data: { hName: 'mark' } }, token)
      this.exit(token)
    },
  } })
  return (tree: Root) => {
    const walk = (node: Root | RootContent) => {
      if (node.type === 'blockquote') {
        const paragraph = node.children[0]
        const text = paragraph?.type === 'paragraph' ? paragraph.children[0] : undefined
        if (text?.type === 'text') {
          const match = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/u.exec(text.value)
          if (match) {
            text.value = text.value.slice(match[0].length)
            node.data = { ...node.data, hName: 'aside', hProperties: { className: ['hbs-markdown-alert'], dataAlert: match[1].toLowerCase() } }
          }
        }
      }
      if ('children' in node) node.children.forEach(child => walk(child as RootContent))
    }
    walk(tree)
  }
}
