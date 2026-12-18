// SPDX-License-Identifier: MPL-2.0
import { parse as parseHtml } from 'parse5'
import { parse as parseJs } from 'acorn'
import { parseHbsMotionParamSchema } from '../../../contracts-store/src/index.ts'
import type { HbsMotionParamSchema } from '../../../contracts-store/src/index.ts'
import { sdkShim } from './sdkShim.ts'

interface JsNode {
  type: string
  [key: string]: unknown
}
const ast = (v: unknown): v is JsNode => !!v && typeof v === 'object' && 'type' in v && typeof v.type === 'string'
const keyOf = (v: unknown) => (ast(v) ? (v.name ?? v.value) : undefined)
function walk(v: unknown, visit: (n: JsNode) => void) {
  if (Array.isArray(v)) v.forEach((child) => walk(child, visit))
  else if (ast(v)) {
    visit(v)
    Object.values(v).forEach((child) => walk(child, visit))
  }
}

// Read the declaration as data. No card code executes in the Node service.
function literal(node: unknown, bindings: Map<unknown, unknown>, seen = new Set<unknown>()): unknown {
  if (!ast(node) || seen.has(node)) throw Error('参数定义必须是静态数据')
  const next = new Set(seen).add(node)
  if (node.type === 'Literal') return node.value
  if (node.type === 'Identifier') return literal(bindings.get(node.name), bindings, next)
  if (node.type === 'UnaryExpression' && node.operator === '-') return -Number(literal(node.argument, bindings, next))
  if (node.type === 'ArrayExpression' && Array.isArray(node.elements))
    return node.elements.map((e) => literal(e, bindings, next))
  if (node.type === 'ObjectExpression' && Array.isArray(node.properties)) {
    return Object.fromEntries(
      node.properties.map((p) => {
        if (!ast(p) || p.type !== 'Property' || p.computed || p.kind !== 'init' || typeof keyOf(p.key) !== 'string')
          throw Error('无效的 schema 属性')
        return [keyOf(p.key), literal(p.value, bindings, next)]
      }),
    )
  }
  throw Error('参数定义必须是静态数据')
}
interface Issue {
  code: string
  message: string
}
export function validateMotionHtml(input: unknown) {
  const errors: Issue[] = [],
    warnings: Issue[] = []
  let schema: HbsMotionParamSchema | undefined
  const issue = (code: string, message: string) => errors.push({ code, message })
  if (typeof input !== 'string') throw TypeError('需要 HTML 字符串')
  const tree = parseHtml(input)
  const forbidden = new Set([
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'eval',
    'Function',
    'Worker',
    'SharedWorker',
    'sendBeacon',
    'importScripts',
  ])
  function inspectScript(source: string) {
    if (source.trim() === sdkShim.trim()) return
    try {
      const program = parseJs(source, { ecmaVersion: 'latest' })
      const bindings = new Map<unknown, unknown>()
      walk(program, (n) => {
        if (n.type === 'VariableDeclarator') bindings.set(keyOf(n.id), n.init)
        if (n.type === 'FunctionDeclaration') bindings.set(keyOf(n.id), n)
      })
      walk(program, (n) => {
        if (n.type === 'ImportExpression' || (n.type === 'Identifier' && forbidden.has(String(n.name))))
          issue('UNSAFE_API', '禁止网络或动态代码调用：' + String(n.name ?? 'import'))
        if (n.type !== 'MemberExpression') return
        const key = keyOf(n.property)
        if (forbidden.has(String(key))) issue('UNSAFE_API', '禁止网络或动态代码调用：' + String(key))
        if (
          (keyOf(n.object) === 'Math' && key === 'random') ||
          (['Date', 'performance'].includes(String(keyOf(n.object))) && key === 'now')
        ) {
          warnings.push({
            code: 'NONDETERMINISTIC',
            message: '请用 window.__hbsStudio.random(seed) 或 seek(t) 提供的时间',
          })
        }
      })
      walk(program, (n) => {
        const callee = n.callee
        if (
          n.type !== 'CallExpression' ||
          !ast(callee) ||
          keyOf(callee.property) !== 'register' ||
          !ast(callee.object) ||
          keyOf(callee.object.property) !== '__hbsStudio' ||
          keyOf(callee.object.object) !== 'window'
        )
          return
        const arg: unknown = Array.isArray(n.arguments) ? n.arguments[0] : undefined
        const card = ast(arg) && arg.type === 'Identifier' ? bindings.get(arg.name) : arg
        if (!ast(card) || !Array.isArray(card.properties)) throw Error('缺少注册对象')
        const props = card.properties.filter(ast)
        for (const key of ['configure', 'seek']) {
          let fn = props.find((p) => keyOf(p.key) === key)?.value
          if (ast(fn) && fn.type === 'Identifier') fn = bindings.get(fn.name)
          if (!ast(fn) || !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(fn.type))
            throw Error('缺少函数 ' + key)
        }
        if (schema) throw Error('重复注册动效卡')
        schema = parseHbsMotionParamSchema(literal(props.find((p) => keyOf(p.key) === 'schema')?.value, bindings))
      })
    } catch (e) {
      issue('INVALID_SCRIPT', e instanceof Error ? e.message : '无法解析动效脚本')
    }
  }
  const urlAttributes = new Set([
    'src',
    'href',
    'srcset',
    'action',
    'formaction',
    'poster',
    'data',
    'background',
    'srcdoc',
    'ping',
  ])
  const inlineImage = (value: string) => /^data:image\/(?:png|jpeg|webp|gif|avif);base64,[a-z0-9+/=\s]+$/iu.test(value)
  function css(value: string) {
    const urls = Array.from(value.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/giu), (match) => match[2]!.trim())
    if (/@import\b/i.test(value) || urls.some((url) => !url.startsWith('#') && !inlineImage(url)))
      issue('EXTERNAL_RESOURCE', '样式引用了非内联资源')
  }
  function visit(node: (typeof tree.childNodes)[number]) {
    if ('tagName' in node) {
      if (['iframe', 'object', 'embed', 'base', 'form', 'foreignObject'].includes(node.tagName))
        issue('UNSAFE_ELEMENT', '不支持的元素 ' + node.tagName)
      for (const a of node.attrs) {
        if (
          urlAttributes.has(a.name) &&
          !a.value.startsWith('#') &&
          !(node.tagName === 'img' && a.name === 'src' && inlineImage(a.value))
        )
          issue('EXTERNAL_RESOURCE', '不支持的外部资源 ' + a.name)
        if (/^on/i.test(a.name) || (a.name === 'http-equiv' && a.value.toLowerCase() === 'refresh'))
          issue('UNSAFE_ELEMENT', '禁止内联事件或页面跳转')
        if (a.name === 'style') css(a.value)
      }
      const content = node.childNodes.map((c) => ('value' in c ? c.value : '')).join('')
      if (node.tagName === 'style') css(content)
      if (node.tagName === 'script') inspectScript(content)
      if ('content' in node) node.content.childNodes.forEach(visit)
    }
    if ('childNodes' in node) node.childNodes.forEach(visit)
  }
  tree.childNodes.forEach(visit)
  if (!schema) issue('MISSING_SCHEMA', '缺少有效的 window.__hbsStudio.register 和参数定义')
  return { ok: errors.length === 0, errors, warnings, schema: schema as HbsMotionParamSchema | undefined }
}
