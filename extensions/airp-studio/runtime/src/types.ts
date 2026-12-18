// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'

export type Db = DatabaseSync
export type Row = Record<string, SQLOutputValue>
export type Input = Record<string, unknown>
export type Point = [number, number]
export interface NodeSeed { id: string; parent: string | null; level: number; name: string; x: number; y: number; outdoors?: boolean; objects?: string[] }
export interface ActorSeed { id: string; name: string; height: number; node: string; persona: string }
export interface DeviceSeed { id: string; owner: string; name: string; form: 'phone' | 'tablet' | 'laptop' | 'desktop'; skin: string; placed?: string }
export interface Fact { id: string; truth: string; views: Record<string, string> }
export interface Lore { id: string; text: string; keywords?: string[]; pattern?: string; nodes?: string[]; present?: string[]; audience?: string[] }
export interface Cartridge {
  id: string; title: string; description: string; player: string; timezone: string; startAt: number
  nodes: NodeSeed[]; edges: { from: string; to: string; points: Point[] }[]
  actors: ActorSeed[]; devices: DeviceSeed[]; friends: [string, string][]
  channels: { id: string; name: string; members: string[]; dormant?: number }[]
  posts: { author: string; text: string }[]; facts: Fact[]; lore: Lore[]
  schedules: { id: string; minute: number; tag: string }[]
}
export class EngineError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
export function fail(code: string, message: string): never { throw new EngineError(code, message) }
export function object(value: unknown): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', '需要对象参数。')
  return value as Input
}
export function string(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) fail('INVALID_INPUT', '无效的文本字段 ' + field)
  return value
}
export function str(input: Input, field: string): string { return string(input[field], field) }
export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) fail('INVALID_INPUT', '需要数组。')
  return value
}
export function strings(value: unknown): string[] { return list(value).map(v => string(v, '列表项')) }
export function number(value: unknown, label: string, min = -Infinity, max = Infinity): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail('INVALID_INPUT', '数值越界 ' + label)
  return value
}
export function integer(value: unknown, label: string, min = 0): number {
  const n = number(value, label, min)
  if (!Number.isSafeInteger(n)) fail('INVALID_INPUT', '需要整数 ' + label)
  return n
}
export function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('INVALID_INPUT', '需要布尔值。')
  return value
}
export function choice<const T extends string>(value: unknown, choices: readonly T[]): T {
  if (!choices.some(v => v === value)) fail('INVALID_INPUT', '可选值为 ' + choices.join(' / '))
  return value as T
}
export function parse(value: unknown): unknown { return JSON.parse(string(value, 'JSON')) as unknown }
export function all(db: Db, sql: string, ...params: SQLInputValue[]): Row[] { return db.prepare(sql).all(...params) }
export function one(db: Db, sql: string, ...params: SQLInputValue[]): Row {
  return db.prepare(sql).get(...params) ?? fail('NOT_FOUND', '当前记录不存在。')
}
export function write(db: Db, sql: string, ...params: SQLInputValue[]) { return db.prepare(sql).run(...params) }
export function tx<T>(db: Db, run: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run();
    db.exec('COMMIT');
    return result
  }
  catch (error) {
    db.exec('ROLLBACK');
    throw error
  }
}
export const uid = () => randomUUID()
export function player(db: Db): string { return str(one(db, 'SELECT player FROM world'), 'player') }
export function requireDeveloper(db: Db) {
  if (one(db, 'SELECT developerMode FROM world').developerMode !== 1) fail('DEVELOPER_REQUIRED', '此操作需要在本世界显式开启开发者模式。')
}
export function mediaName(value: unknown): string {
  const name = string(value, 'mediaId')
  if (!/^[a-f0-9]{64}\.(?:png|jpg|gif|webp|svg|wav|mp3|ogg|mp4|webm)$/u.test(name)) fail('INVALID_MEDIA', '需要私有媒体文件标识。')
  return name
}
export function sanitizeToolOutputForModel(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/data:[\w.+/-]+;base64,[a-z\d+/=\s]+/giu, '[媒体请使用 mediaId]')
  if (Array.isArray(value)) return value.map(sanitizeToolOutputForModel)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [String(sanitizeToolOutputForModel(k)), sanitizeToolOutputForModel(v)]))
  return value
}
export function enqueue(db: Db, actor: string, reason: string, at: number, source: 'stage' | 'device' = 'stage') {
  if (actor === player(db)) return
  write(db, 'INSERT OR REPLACE INTO wake_signals VALUES (?,?,?,?)', actor, source, reason, at)
  write(db, 'INSERT INTO wakes(actor,reason,at,source) VALUES (?,?,?,?) ON CONFLICT(actor) DO UPDATE SET failed=NULL', actor, reason, at, source)
}
export function page(input: Input) {
  return { offset: integer(input.offset ?? 0, 'offset'), limit: integer(input.limit ?? 30, 'limit', 1) }
}
