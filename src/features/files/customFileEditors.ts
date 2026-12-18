// SPDX-License-Identifier: MPL-2.0
import type { ComponentType } from 'react'
import type { FileOpenStrategy, WorkspaceFileResource } from '@shared/workspace/workspaceFiles'

export interface CustomFileEditorProps {
  file: WorkspaceFileResource
  strategy: FileOpenStrategy
  loading?: boolean
  onOpenInSystem?: (() => void) | null
}

export interface CustomFileEditorDefinition {
  id: string
  priority: number
  canOpen: (file: WorkspaceFileResource, strategy: FileOpenStrategy) => boolean
  Viewer: ComponentType<CustomFileEditorProps>
}

const customFileEditors: CustomFileEditorDefinition[] = []

export function registerCustomFileEditor(definition: CustomFileEditorDefinition): () => void {
  customFileEditors.push(definition)
  customFileEditors.sort((left, right) => right.priority - left.priority)

  return () => {
    const index = customFileEditors.findIndex((entry) => entry.id === definition.id)
    if (index >= 0) {
      customFileEditors.splice(index, 1)
    }
  }
}

export function listCustomFileEditors(): CustomFileEditorDefinition[] {
  return [...customFileEditors]
}

export function resolveCustomFileEditor(
  file: WorkspaceFileResource,
  strategy: FileOpenStrategy,
): CustomFileEditorDefinition | null {
  return customFileEditors.find((entry) => entry.canOpen(file, strategy)) ?? null
}
