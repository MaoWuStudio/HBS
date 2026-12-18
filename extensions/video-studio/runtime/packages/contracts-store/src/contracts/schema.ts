// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'

export const id = z.string().min(1)
export const natural = z.int().nonnegative()
export const positiveInt = z.int().positive()
export const fraction = z.number().min(0).max(1)
export const rateSchema = z.strictObject({ num: positiveInt, den: positiveInt })
export const rectSchema = z.strictObject({ x: fraction, y: fraction, w: fraction, h: fraction })
  .refine(r => r.x + r.w <= 1 && r.y + r.h <= 1, '矩形超出画面边界')
export const wordTiming = z.strictObject({ wordId: id, text: z.string(), startUs: natural, endUs: natural })
  .refine(v => v.endUs >= v.startUs, '词尾早于词首')

// JsonValue already carries readonly recursively and needs no further expansion.
export type Immutable<T> = [JsonValue] extends [T] ? T
  : T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T
export type Contract<S extends z.ZodType> = Immutable<z.output<S>>

// Refuse values that JSON.stringify would silently drop or convert.
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue }

function isJson(value: unknown, ancestors: Set<object>): value is JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || ancestors.has(value)) return false
  const array = Array.isArray(value)
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false
  if (Object.getOwnPropertySymbols(value).length > 0 || 'toJSON' in value && typeof value.toJSON === 'function') return false
  const keys = Object.keys(value)
  if (Object.getOwnPropertyNames(value).length !== keys.length + (array ? 1 : 0)) return false
  if (array && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) return false
  ancestors.add(value)
  const valid = keys.every(key => isJson(Reflect.get(value, key), ancestors))
  ancestors.delete(value)
  return valid
}

export const jsonValue = z.custom<JsonValue>(value => isJson(value, new Set()), '需要可无损保存的 JSON 值')

// Dictionary keys come from users (tokens, parameters and table columns).
// Keep all own keys, including names inherited by ordinary JavaScript objects.
export function dictionary<S extends z.ZodType>(values: S) {
  return z.custom<Record<string, z.output<S>>>(input =>
    input !== null && typeof input === 'object' && !Array.isArray(input) &&
    Object.values(input).every(item => values.safeParse(item).success), '参数字典的字段无效')
}

function freezeTree(value: unknown): void {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child)
    Object.freeze(value)
  }
}

export function decode<S extends z.ZodType>(schema: S, input: unknown): Contract<S> {
  jsonValue.parse(input)
  const parsed = schema.parse(structuredClone(input))
  freezeTree(parsed)
  return parsed as Contract<S>
}

export function parseStored<S extends z.ZodType>(schema: S, value: unknown): Contract<S> {
  const input: unknown = JSON.parse(z.string().parse(value))
  return decode(schema, input)
}
