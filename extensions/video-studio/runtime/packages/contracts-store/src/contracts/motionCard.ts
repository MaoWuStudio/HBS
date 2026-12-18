// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { decode, dictionary, id, jsonValue, rectSchema } from './schema.ts'
import type { Contract } from './schema.ts'

const base = { key: id, label: z.string(), group: z.string().optional() }
const field = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type: z.literal('text'), multiline: z.boolean().optional(), default: z.string() }),
  z.strictObject({
    ...base, type: z.enum(['number', 'range']), min: z.number(), max: z.number(),
    step: z.number().positive().optional(), unit: z.string().optional(), default: z.number(),
  }).refine(v => v.min <= v.default && v.default <= v.max, '默认数值超出范围'),
  z.strictObject({ ...base, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({
    ...base, type: z.literal('select'), options: z.strictObject({ value: id, label: z.string() }).array(), default: id,
  }).refine(v => v.options.some(option => option.value === v.default), '默认选项不存在'),
  z.strictObject({ ...base, type: z.literal('color'), default: id }),
  z.strictObject({ ...base, type: z.literal('colorToken'), defaultToken: id, allowRawHex: z.boolean().optional() }),
  z.strictObject({
    ...base, type: z.literal('table'), columns: z.strictObject({ key: id, label: z.string(), kind: z.enum(['text', 'number']) }).array(),
    default: dictionary(z.union([z.string(), z.number()])).array(),
  }).refine(table => {
    const columns = new Map(table.columns.map(column => [column.key, column.kind]))
    return columns.size === table.columns.length && table.default.every(row =>
      Object.entries(row).every(([key, value]) => columns.get(key) === (typeof value === 'number' ? 'number' : 'text')))
  }, '表格列键重复或默认单元格与列定义不符'),
  z.strictObject({ ...base, type: z.literal('rectNorm'), default: rectSchema }),
])
const schema = z.strictObject({
  schemaVersion: z.literal(1), templateId: id, title: id, defaultDurationSec: z.number().positive(),
  transparentBackground: z.boolean(), fields: field.array(),
}).refine(v => new Set(v.fields.map(f => f.key)).size === v.fields.length, '字段键重复')
const params = dictionary(jsonValue)
const instance = z.strictObject({
  cardId: id, templateId: id, htmlPath: id, schema, params, boundSubjectId: id.nullable(),
  tokenOverrides: dictionary(z.string()),
}).refine(v => v.templateId === v.schema.templateId, '模板标识不匹配')
export type HbsMotionField = Contract<typeof field>
export type HbsMotionParamSchema = Contract<typeof schema>
export type ParamsPatch = Contract<typeof params>
export type MotionCardInstance = Contract<typeof instance>
export const parseHbsMotionField = (input: unknown) => decode(field, input)
export const parseHbsMotionParamSchema = (input: unknown) => decode(schema, input)
export const parseParamsPatch = (input: unknown) => decode(params, input)
export const parseMotionCardInstance = (input: unknown) => decode(instance, input)
