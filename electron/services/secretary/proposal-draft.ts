// SPDX-License-Identifier: MPL-2.0
import type { HbsEditableDraft, HbsProposalBatchItem } from '@hongbaoshu/frontend-api/plugin'
import { record, required } from './secretary-store'

export function readDraft(raw: unknown): HbsEditableDraft | undefined {
  if (raw === undefined) return
  if (!record(raw) || Object.keys(raw).some((key) => !['to', 'cc', 'subject', 'body', 'fields'].includes(key)))
    throw new Error('草稿格式无效。')
  const result: HbsEditableDraft = {}
  for (const key of ['to', 'cc', 'subject', 'body'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new Error('草稿字段须为文本。')
    result[key] = value
  }
  if (raw.fields !== undefined) {
    if (!Array.isArray(raw.fields)) throw new Error('自定义字段格式无效。')
    result.fields = raw.fields.map((item: unknown) => {
      if (
        !record(item) ||
        typeof item.value !== 'string' ||
        (item.multiline !== undefined && typeof item.multiline !== 'boolean')
      )
        throw new Error('自定义字段无效。')
      return { key: required(item.key), label: required(item.label), value: item.value, multiline: item.multiline }
    })
    if (new Set(result.fields.map((f) => f.key)).size !== result.fields.length) throw new Error('草稿字段重复。')
  }
  return result
}
export function readBatch(raw: unknown): HbsProposalBatchItem[] | undefined {
  if (raw === undefined) return
  if (!Array.isArray(raw)) throw new Error('勾选清单无效。')
  const items = raw.map((item: unknown) => {
    if (
      !record(item) ||
      (item.detail !== undefined && typeof item.detail !== 'string') ||
      (item.defaultSelected !== undefined && typeof item.defaultSelected !== 'boolean')
    )
      throw new Error('清单项无效。')
    return {
      id: required(item.id),
      label: required(item.label),
      detail: item.detail,
      defaultSelected: item.defaultSelected,
    }
  })
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new Error('清单项重复。')
  return items
}
export function applyProposalEdits(payload: Record<string, unknown>, input: Record<string, unknown>) {
  const original = readDraft(payload.editableDraft),
    patch = readDraft(input.draftPatch)
  if (patch && (!original || Object.keys(patch).some((k) => !Object.hasOwn(original, k))))
    throw new Error('该字段不可编辑。')
  const fields = original?.fields?.map((field) => ({
    ...field,
    value: patch?.fields?.find((p) => p.key === field.key)?.value ?? field.value,
  }))
  if (patch?.fields?.some((field) => !original?.fields?.some((f) => f.key === field.key)))
    throw new Error('未知草稿字段。')
  const items = readBatch(payload.batchItems)
  const ids: unknown = input.selectedItemIds ?? items?.filter((i) => i.defaultSelected !== false).map((i) => i.id)
  if (
    ids !== undefined &&
    (!items ||
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === 'string' && items.some((i) => i.id === id)) ||
      new Set(ids).size !== ids.length)
  )
    throw new Error('选中项无效。')
  return {
    ...(original && { editableDraft: { ...original, ...patch, ...(fields && { fields }) } }),
    ...(Array.isArray(ids) && { selectedItemIds: ids as string[] }),
  }
}
