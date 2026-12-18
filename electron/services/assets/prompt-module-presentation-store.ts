// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  defaultPromptModulePresentationState,
  type PromptModulePresentationMutation,
  type PromptModulePresentationOverride,
  type PromptModulePresentationState,
  type PromptModuleTag,
} from '@shared/assets/promptModulePresentation'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import { resolveAppStorageBaseDir } from '../persistence/app-storage-paths'

interface StoredTag extends PromptModuleTag {
  [key: string]: unknown
}

interface StoredOverride extends PromptModulePresentationOverride {
  [key: string]: unknown
}

interface StoredState {
  schemaVersion: 1
  tags: unknown
  moduleOverrides: unknown
  [key: string]: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function nonempty(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('prompt_module_presentation_value_invalid')
  }
  return value
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('prompt_module_presentation_list_invalid')
  }
  return [...new Set(value.map(nonempty))]
}

function storedStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && Boolean(item.trim()))
}

function validOverride(value: unknown): value is StoredOverride {
  return isRecord(value) && (value.tags === undefined || storedStrings(value.tags))
}

function documentPath(): string {
  return path.join(resolveAppStorageBaseDir(), 'prompt-module-presentation.json')
}

function readState(filename: string): StoredState {
  const document = readConfigDocument(filename)
  if (document.status === 'absent') return { ...defaultPromptModulePresentationState() }
  if (document.status !== 'valid') throw new Error('prompt_module_presentation_storage_invalid')
  const state = document.parsed
  if (state.schemaVersion !== 1) throw new Error('prompt_module_presentation_storage_incompatible')
  return state as unknown as StoredState
}

function projectPresentation(state: StoredState): {
  projected: PromptModulePresentationState
  incomplete: boolean
} {
  let incomplete = !Array.isArray(state.tags) || !isRecord(state.moduleOverrides)
  const rawTags: unknown[] = Array.isArray(state.tags) ? state.tags : []
  const claims = new Map<string, number>()
  for (const tag of rawTags) {
    if (isRecord(tag) && typeof tag.id === 'string') {
      claims.set(tag.id, (claims.get(tag.id) ?? 0) + 1)
    }
  }
  const tags = rawTags.filter(
    (tag): tag is StoredTag =>
      isRecord(tag)
      && typeof tag.id === 'string'
      && Boolean(tag.id.trim())
      && claims.get(tag.id) === 1
      && typeof tag.name === 'string'
      && Boolean(tag.name.trim())
      && (tag.deleted === undefined || typeof tag.deleted === 'boolean'),
  )
  incomplete ||= tags.length !== rawTags.length

  const moduleOverrides = Object.fromEntries(
    Object.entries(isRecord(state.moduleOverrides) ? state.moduleOverrides : {}).flatMap(([id, entry]) => {
      if (!id.trim() || !validOverride(entry)) {
        incomplete = true
        return []
      }
      return [[id, entry]]
    }),
  )

  return {
    projected: {
      schemaVersion: 1,
      tags,
      moduleOverrides,
    },
    incomplete,
  }
}

function persist(filename: string, state: StoredState): void {
  writeConfigDocumentAtomically({
    configPath: filename,
    backupPath: `${filename}.bak`,
    contents: `${JSON.stringify(state, null, 2)}\n`,
  })
}

export function readPromptModulePresentationMutation(raw: unknown): PromptModulePresentationMutation {
  if (!isRecord(raw)) throw new Error('prompt_module_presentation_request_invalid')
  const allowedKeys =
    raw.action === 'set-module-tags'
      ? ['action', 'moduleId', 'tags']
      : raw.action === 'create-tag'
        ? ['action', 'name']
        : raw.action === 'rename-tag'
          ? ['action', 'tagId', 'name']
          : raw.action === 'delete-tag'
            ? ['action', 'tagId']
            : null
  if (!allowedKeys || Object.keys(raw).some((key) => !allowedKeys.includes(key))) {
    throw new Error('prompt_module_presentation_request_invalid')
  }
  switch (raw.action) {
    case 'set-module-tags':
      return {
        action: 'set-module-tags',
        moduleId: nonempty(raw.moduleId),
        tags: uniqueStrings(raw.tags),
      }
    case 'create-tag':
      return {
        action: 'create-tag',
        name: nonempty(raw.name).trim(),
      }
    case 'rename-tag':
      return {
        action: 'rename-tag',
        tagId: nonempty(raw.tagId),
        name: nonempty(raw.name).trim(),
      }
    case 'delete-tag':
      return {
        action: 'delete-tag',
        tagId: nonempty(raw.tagId),
      }
    default:
      throw new Error('prompt_module_presentation_request_invalid')
  }
}

export async function readPromptModulePresentationState(): Promise<PromptModulePresentationState> {
  const state = readState(documentPath())
  return projectPresentation(state).projected
}

export async function mutatePromptModulePresentationState(
  raw: unknown,
): Promise<PromptModulePresentationState> {
  const action = readPromptModulePresentationMutation(raw)
  const filename = documentPath()
  const current = readState(filename)
  const { projected } = projectPresentation(current)
  let next: StoredState = current

  if (action.action === 'set-module-tags') {
    if (!isRecord(current.moduleOverrides)) {
      throw new Error('prompt_module_presentation_storage_invalid')
    }
    const previous = Object.hasOwn(current.moduleOverrides, action.moduleId)
      ? current.moduleOverrides[action.moduleId]
      : undefined
    if (previous !== undefined && !validOverride(previous)) {
      throw new Error('prompt_module_presentation_override_invalid')
    }
    const activeIds = new Set(projected.tags.filter((tag) => !tag.deleted).map((tag) => tag.id))
    if (action.tags.some((id) => !activeIds.has(id))) {
      throw new Error('prompt_module_presentation_tag_not_found')
    }
    const nextOverrides = { ...current.moduleOverrides }
    if (action.tags.length === 0) {
      if (previous) {
        const retained = { ...previous }
        delete retained.tags
        if (Object.keys(retained).length > 0) nextOverrides[action.moduleId] = retained
        else delete nextOverrides[action.moduleId]
      } else {
        delete nextOverrides[action.moduleId]
      }
    } else {
      nextOverrides[action.moduleId] = { ...previous, tags: action.tags }
    }
    next = { ...current, moduleOverrides: nextOverrides }
  } else {
    if (!Array.isArray(current.tags)) {
      throw new Error('prompt_module_presentation_storage_invalid')
    }
    if (action.action === 'create-tag') {
      const existing = projected.tags.find(
        (entry) => !entry.deleted && entry.name.toLowerCase() === action.name.toLowerCase(),
      )
      if (existing) {
        return projected
      }
      next = {
        ...current,
        tags: [...current.tags, { id: randomUUID(), name: action.name }],
      }
    } else {
      const tag = projected.tags.find((entry) => entry.id === action.tagId && !entry.deleted)
      if (!tag) throw new Error('prompt_module_presentation_tag_not_found')
      next = {
        ...current,
        tags: current.tags.map((entry: unknown) =>
          entry !== tag
            ? entry
            : action.action === 'rename-tag'
              ? { ...tag, name: action.name }
              : { ...tag, deleted: true },
        ),
      }
    }
  }

  persist(filename, next)
  return projectPresentation(next).projected
}
