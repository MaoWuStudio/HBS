// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useState } from 'react'
import {
  defaultPromptModulePresentationState,
  type PromptModulePresentationMutation,
  type PromptModulePresentationState,
} from '@shared/assets/promptModulePresentation'

function applyLocalMutation(
  current: PromptModulePresentationState,
  mutation: PromptModulePresentationMutation,
): PromptModulePresentationState {
  if (mutation.action === 'create-tag') {
    const trimmed = mutation.name.trim()
    if (!trimmed) return current
    const existing = current.tags.find(
      (tag) => !tag.deleted && tag.name.toLowerCase() === trimmed.toLowerCase(),
    )
    if (existing) return current
    const id = `tag-${crypto.randomUUID().slice(0, 8)}`
    return {
      ...current,
      tags: [...current.tags, { id, name: trimmed }],
    }
  }
  if (mutation.action === 'rename-tag') {
    const trimmed = mutation.name.trim()
    if (!trimmed) return current
    return {
      ...current,
      tags: current.tags.map((tag) =>
        tag.id === mutation.tagId && !tag.deleted ? { ...tag, name: trimmed } : tag,
      ),
    }
  }
  if (mutation.action === 'delete-tag') {
    return {
      ...current,
      tags: current.tags.map((tag) =>
        tag.id === mutation.tagId ? { ...tag, deleted: true } : tag,
      ),
    }
  }
  const uniqueTags = [...new Set(mutation.tags.filter((id) => id.trim()))]
  const nextOverrides = { ...current.moduleOverrides }
  if (uniqueTags.length === 0) {
    delete nextOverrides[mutation.moduleId]
  } else {
    nextOverrides[mutation.moduleId] = { ...nextOverrides[mutation.moduleId], tags: uniqueTags }
  }
  return {
    ...current,
    moduleOverrides: nextOverrides,
  }
}

export function usePromptModulePresentation(enabled: boolean): {
  state: PromptModulePresentationState
  saving: boolean
  mutate: (mutation: PromptModulePresentationMutation) => Promise<PromptModulePresentationState>
} {
  const [state, setState] = useState<PromptModulePresentationState>(() =>
    defaultPromptModulePresentationState(),
  )
  const [saving, setSaving] = useState(false)

  const refresh = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.workbench?.readPromptModulePresentation !== 'function') {
      return
    }
    try {
      const next = await window.workbench.readPromptModulePresentation()
      if (next && next.schemaVersion === 1) {
        setState(next)
      }
    } catch {
      // Retain in-memory presentation state when read is unavailable.
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    void refresh()
    const unsubscribe = window.workbench?.onPromptModulePresentationChanged?.(() => {
      void refresh()
    })
    return () => {
      unsubscribe?.()
    }
  }, [enabled, refresh])

  const mutate = useCallback(
    async (mutation: PromptModulePresentationMutation): Promise<PromptModulePresentationState> => {
      if (typeof window !== 'undefined' && typeof window.workbench?.updatePromptModulePresentation === 'function') {
        setSaving(true)
        try {
          const next = await window.workbench.updatePromptModulePresentation({ mutation })
          setState(next)
          return next
        } finally {
          setSaving(false)
        }
      }
      let nextState = defaultPromptModulePresentationState()
      setState((current) => {
        nextState = applyLocalMutation(current, mutation)
        return nextState
      })
      return nextState
    },
    [],
  )

  return { state, saving, mutate }
}
