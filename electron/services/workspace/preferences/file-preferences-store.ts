// SPDX-License-Identifier: MPL-2.0
import path from 'path'
import type {
  FileEditorPreferences,
  FileExplorerExpandedPathsMap,
  FileExplorerPinnedPathsMap,
} from '@shared/workspace/workspaceFiles'
import {
  loadConfig,
  updateConfig,
  type AppConfig,
} from '../../config/config-store'

type FilePreferencesConfig = Pick<
  AppConfig,
  'fileEditorPreferences' | 'fileExplorerExpandedPaths' | 'fileExplorerPinnedPaths'
>

export interface WorkspaceFilePreferencesStoreDependencies {
  loadConfig: () => FilePreferencesConfig
  updateConfig: (updates: Partial<FilePreferencesConfig>) => FilePreferencesConfig
}

export class WorkspaceFilePreferencesStore {
  constructor(
    private readonly dependencies: WorkspaceFilePreferencesStoreDependencies = {
      loadConfig,
      updateConfig,
    },
  ) {}

  loadFileEditorPreferences(): FileEditorPreferences {
    const config = this.dependencies.loadConfig()
    return {
      associations: config.fileEditorPreferences?.associations ?? {},
      resourceOverrides: config.fileEditorPreferences?.resourceOverrides ?? {},
    }
  }

  saveFileEditorPreferences(preferences: FileEditorPreferences): FileEditorPreferences {
    const next = this.dependencies.updateConfig({
      fileEditorPreferences: {
        associations: preferences.associations ?? {},
        resourceOverrides: preferences.resourceOverrides ?? {},
      },
    })

    return {
      associations: next.fileEditorPreferences?.associations ?? {},
      resourceOverrides: next.fileEditorPreferences?.resourceOverrides ?? {},
    }
  }

  loadFileExplorerExpandedPaths(workspacePath: string): string[] {
    const config = this.dependencies.loadConfig()
    const normalizedWorkspacePath = this.normalizeWorkspaceStateKey(workspacePath)
    if (!normalizedWorkspacePath) {
      return []
    }
    return this.normalizeExpandedFolderPaths(
      config.fileExplorerExpandedPaths?.[normalizedWorkspacePath] ?? [],
    )
  }

  saveFileExplorerExpandedPaths(workspacePath: string, expandedPaths: string[]): string[] {
    const normalizedWorkspacePath = this.normalizeWorkspaceStateKey(workspacePath)
    if (!normalizedWorkspacePath) {
      return []
    }

    const config = this.dependencies.loadConfig()
    const normalizedExpandedPaths = this.normalizeExpandedFolderPaths(expandedPaths)
    const currentExpandedPaths = this.normalizeExpandedFolderPaths(
      config.fileExplorerExpandedPaths?.[normalizedWorkspacePath] ?? [],
    )
    if (this.areStringListsEqual(currentExpandedPaths, normalizedExpandedPaths)) {
      return currentExpandedPaths
    }

    const next = this.dependencies.updateConfig({
      fileExplorerExpandedPaths: {
        [normalizedWorkspacePath]: normalizedExpandedPaths,
      } satisfies FileExplorerExpandedPathsMap,
    })

    return this.normalizeExpandedFolderPaths(
      next.fileExplorerExpandedPaths?.[normalizedWorkspacePath] ?? [],
    )
  }

  loadFileExplorerPinnedPaths(workspacePath: string): string[] {
    const config = this.dependencies.loadConfig()
    const normalizedWorkspacePath = this.normalizeWorkspaceStateKey(workspacePath)
    if (!normalizedWorkspacePath) {
      return []
    }
    return this.normalizePinnedFilePaths(
      config.fileExplorerPinnedPaths?.[normalizedWorkspacePath] ?? [],
    )
  }

  saveFileExplorerPinnedPaths(workspacePath: string, pinnedPaths: string[]): string[] {
    const normalizedWorkspacePath = this.normalizeWorkspaceStateKey(workspacePath)
    if (!normalizedWorkspacePath) {
      return []
    }

    const normalizedPinnedPaths = this.normalizePinnedFilePaths(pinnedPaths)
    const next = this.dependencies.updateConfig({
      fileExplorerPinnedPaths: {
        [normalizedWorkspacePath]: normalizedPinnedPaths,
      } satisfies FileExplorerPinnedPathsMap,
    })

    return this.normalizePinnedFilePaths(
      next.fileExplorerPinnedPaths?.[normalizedWorkspacePath] ?? [],
    )
  }

  private normalizeWorkspaceStateKey(workspacePath: string): string {
    const normalized = typeof workspacePath === 'string' ? workspacePath.trim() : ''
    if (!normalized) {
      return ''
    }
    return path.resolve(normalized).replace(/\\/g, '/')
  }

  private normalizeExpandedFolderPaths(expandedPaths: string[]): string[] {
    const normalized = Array.isArray(expandedPaths)
      ? expandedPaths
        .filter((expandedPath): expandedPath is string => typeof expandedPath === 'string')
        .map((expandedPath) => expandedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
        .filter(Boolean)
      : []

    return [...new Set(normalized)].sort((left, right) => left.localeCompare(right))
  }

  private areStringListsEqual(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
      return false
    }

    return left.every((value, index) => value === right[index])
  }

  private normalizePinnedFilePaths(pinnedPaths: string[]): string[] {
    const normalized = Array.isArray(pinnedPaths)
      ? pinnedPaths
        .filter((pinnedPath): pinnedPath is string => typeof pinnedPath === 'string')
        .map((pinnedPath) => pinnedPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim())
        .filter(Boolean)
      : []

    return [...new Set(normalized)].sort((left, right) => left.localeCompare(right))
  }
}
