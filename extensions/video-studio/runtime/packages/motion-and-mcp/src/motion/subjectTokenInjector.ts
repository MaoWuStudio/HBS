// SPDX-License-Identifier: MPL-2.0
import { readFile, readdir } from 'node:fs/promises'
import { z } from 'zod'
import { below, component } from '../mcp/leaseAndSlotResolver.ts'
import { parseSubject, parseParamsPatch } from '../../../contracts-store/src/index.ts'
import type { HbsMotionParamSchema, Subject, JsonValue } from '../../../contracts-store/src/index.ts'
import { inlineJson, sdkShim } from './sdkShim.ts'

export async function readSubject(root: string, id: string) {
  const file = await below(root, ['.hbs', 'subjects', component(id), 'subject.json'])
  const result = parseSubject(JSON.parse(await readFile(file, 'utf8')))
  if (result.id !== id) throw Error('主体 ID 与目录不匹配')
  return result
}
export async function listSubjects(root: string) {
  let dir
  try {
    dir = await below(root, ['.hbs', 'subjects'])
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { subjects: [], errors: [] }
    throw error
  }
  const subjects: Subject[] = [],
    errors: { id: string; message: string }[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      subjects.push(await readSubject(root, entry.name))
    } catch (e) {
      errors.push({ id: entry.name, message: e instanceof Error ? e.message : '读取主体失败' })
    }
  }
  return { subjects, errors }
}
const aliases: Record<string, string> = {
  '--surface-2': '--motion-surface-alt',
  '--text-primary': '--motion-text',
  '--text-tertiary': '--motion-muted',
  '--border-subtle': '--motion-border',
  '--success': '--motion-success',
  '--danger': '--motion-danger',
  '--font-family': '--motion-font-sans',
  '--font-mono': '--motion-font-mono',
  '--radius-md': '--motion-radius',
}
export function motionTokens(subject: Subject | null, overrides: unknown = {}) {
  const tokens: Record<string, string> = {}
  if (subject?.c1) tokens['--motion-primary'] = subject.c1
  if (subject?.c2) tokens['--motion-surface'] = subject.c2
  for (const [key, value] of Object.entries(subject?.tokens ?? {})) {
    const name = aliases[key] ?? key
    if (name.startsWith('--motion-')) tokens[name] = value
  }
  Object.assign(tokens, z.record(z.string().regex(/^--motion-[a-z0-9-]+$/), z.string()).parse(overrides))
  if (tokens['--motion-font-sans'] && !tokens['--motion-font']) tokens['--motion-font'] = tokens['--motion-font-sans']
  for (const value of Object.values(tokens))
    if (/[;{}<>\\]|url\s*\(|@import|\/\*/i.test(value)) throw Error('不支持的主体令牌值')
  return tokens
}
function tableCell(key: string) {
  const match = /^(.+)\[(\d+)\]\.([^.[\]]+)$/u.exec(key)
  return match ? { field: match[1]!, index: Number(match[2]), column: match[3]! } : null
}
export function paramValue(params: Record<string, JsonValue>, key: string): JsonValue {
  if (Object.hasOwn(params, key)) return params[key]!
  const cell = tableCell(key)
  if (cell && Array.isArray(params[cell.field])) {
    const row = (params[cell.field] as readonly JsonValue[])[cell.index]
    if (row && typeof row === 'object' && Object.hasOwn(row, cell.column))
      return (row as Record<string, JsonValue>)[cell.column]!
  }
  throw Error('未定义的动效卡参数：' + key)
}
export function mergeParams(schema: HbsMotionParamSchema, patch: unknown, base: Record<string, JsonValue> = {}) {
  const params: Record<string, JsonValue> = Object.create(null)
  const updates: Record<string, JsonValue> = Object.assign(Object.create(null), base)
  for (const [key, value] of Object.entries(parseParamsPatch(patch))) {
    if (schema.fields.some((f) => f.key === key)) {
      updates[key] = value
      continue
    }
    const cell = tableCell(key)
    const f = cell && schema.fields.find((f) => f.key === cell.field)
    if (!cell || f?.type !== 'table' || !f.columns.some((c) => c.key === cell.column))
      throw Error('未定义的动效卡参数：' + key)
    const source = updates[f.key] ?? f.default
    if (!Array.isArray(source) || !source[cell.index]) throw Error('动效卡数据行不存在')
    const rows = [...source]
    rows[cell.index] = { ...rows[cell.index], [cell.column]: value }
    updates[f.key] = rows
  }
  for (const f of schema.fields) {
    const v = Object.hasOwn(updates, f.key) ? updates[f.key] : f.type === 'colorToken' ? f.defaultToken : f.default
    switch (f.type) {
      case 'number':
      case 'range':
        z.number().min(f.min).max(f.max).parse(v)
        break
      case 'boolean':
        z.boolean().parse(v)
        break
      case 'select':
        if (!f.options.some((o) => o.value === v)) throw Error('选项无效：' + f.key)
        break
      case 'table':
        for (const row of z.array(z.record(z.string(), z.unknown())).parse(v)) {
          for (const col of f.columns) (col.kind === 'number' ? z.number() : z.string()).parse(row[col.key])
          if (Object.keys(row).some((k) => !f.columns.some((c) => c.key === k))) throw Error('未定义的数据列')
        }
        break
      case 'rectNorm': {
        const r = z
          .strictObject({ x: z.number().min(0), y: z.number().min(0), w: z.number().min(0), h: z.number().min(0) })
          .parse(v)
        if (r.x + r.w > 1 || r.y + r.h > 1) throw Error('区域超出画面')
        break
      }
      default:
        z.string().parse(v)
    }
    params[f.key] = v!
  }
  if (Object.keys(updates).some((k) => !schema.fields.some((f) => f.key === k))) throw Error('未定义的动效卡参数')
  return params
}
export function configureHtml(
  html: string,
  tokens: Record<string, string>,
  params: Record<string, JsonValue>,
  viewport: { width: number; height: number; fps: number; durationSec: number },
) {
  const policy =
    '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; script-src &apos;unsafe-inline&apos;; style-src &apos;unsafe-inline&apos;; img-src data:; base-uri &apos;none&apos;; form-action &apos;none&apos;">'
  const dom = html.replace(/^\uFEFF?\s*<!doctype[^>]*>/i, '')
  const init = '<script>window.__hbsStudio.configure(' + inlineJson({ tokens, params, viewport }) + ')</script>'
  const shim = dom.includes('<script>' + sdkShim + '</script>') ? '' : '<script>' + sdkShim + '</script>'
  return '<!doctype html>' + policy + shim + dom + init
}
