// SPDX-License-Identifier: MPL-2.0
import type {
  FileEditorPreferences,
  FileOpenPreferenceResolution,
  WorkspaceFileContent,
  WorkspaceFileOpenKind,
} from '@shared/workspace/workspaceFiles'

export const DEFAULT_FILE_EDITOR_PREFERENCES: FileEditorPreferences = {
  associations: {},
  resourceOverrides: {},
}

export function normalizeFileEditorPreferences(
  raw: Partial<FileEditorPreferences> | null | undefined,
): FileEditorPreferences {
  return {
    associations: normalizePreferenceMap(raw?.associations),
    resourceOverrides: normalizePreferenceMap(raw?.resourceOverrides),
  }
}

function normalizePreferenceMap(
  raw: Record<string, WorkspaceFileOpenKind> | null | undefined,
): Record<string, WorkspaceFileOpenKind> {
  const next: Record<string, WorkspaceFileOpenKind> = {}
  if (!raw || typeof raw !== 'object') {
    return next
  }

  for (const [key, value] of Object.entries(raw)) {
    if (!key || typeof key !== 'string' || typeof value !== 'string') {
      continue
    }
    next[key] = value as WorkspaceFileOpenKind
  }
  return next
}

export function buildFileEditorResourceKey(absolutePath: string): string {
  return absolutePath.trim().replace(/\\/g, '/')
}

export function buildSessionOpenKindKey(workspacePath: string, relativePath: string): string {
  const normalizedWorkspacePath = workspacePath.trim().replace(/\\/g, '/')
  const normalizedRelativePath = relativePath.trim().replace(/\\/g, '/')
  if (!normalizedWorkspacePath) {
    return normalizedRelativePath
  }
  return `${normalizedWorkspacePath}::${normalizedRelativePath}`
}

export function buildFileEditorAssociationSelectors(file: WorkspaceFileContent): string[] {
  const selectors: string[] = []
  const extension = file.extension.trim().toLowerCase()
  const mimeType = file.mimeType.trim().toLowerCase()

  if (extension) {
    selectors.push(`ext:${extension}`)
  }
  if (mimeType) {
    selectors.push(`mime:${mimeType}`)
  }
  selectors.push(`detected:${file.kind}`)

  return selectors
}

export function resolveFileOpenPreference(input: {
  file: WorkspaceFileContent
  preferences: FileEditorPreferences
}): FileOpenPreferenceResolution {
  const normalizedPreferences = normalizeFileEditorPreferences(input.preferences)
  const resourceKey = buildFileEditorResourceKey(input.file.absolutePath)
  const resourceOverride = normalizedPreferences.resourceOverrides[resourceKey] ?? null

  if (resourceOverride) {
    return {
      preferredOpenKind: resourceOverride,
      source: 'resource_override',
      resourceKey,
    }
  }

  const selectors = buildFileEditorAssociationSelectors(input.file)
  for (const selector of selectors) {
    const association = normalizedPreferences.associations[selector] ?? null
    if (association) {
      return {
        preferredOpenKind: association,
        source: 'association',
        selector,
      }
    }
  }

  return {
    preferredOpenKind: null,
    source: 'default',
  }
}

export function describeFileEditorAssociationTarget(file: WorkspaceFileContent): {
  selector: string | null
  label: string | null
} {
  const extension = file.extension.trim().toLowerCase()
  if (extension) {
    return {
      selector: `ext:${extension}`,
      label: extension,
    }
  }

  const mimeType = file.mimeType.trim().toLowerCase()
  if (mimeType) {
    return {
      selector: `mime:${mimeType}`,
      label: mimeType,
    }
  }

  return {
    selector: `detected:${file.kind}`,
    label: file.kind,
  }
}
