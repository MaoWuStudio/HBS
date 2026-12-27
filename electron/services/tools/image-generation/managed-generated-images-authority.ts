// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import { DEFAULT_LOCAL_WORKSPACE_ID } from '@shared/workspace/workspaceConstants'
import { loadConfig, type AppConfig } from '../../config/config-store'
import {
  issueMainWorkspaceToolExecutionContext,
  releaseMainWorkspaceToolExecutionContext,
  resolvePathWithinToolExecutionContext,
} from '../../sandbox/execution-context/tool-execution-context'
import { normalizeFilesystemPathForComparison } from '../../sandbox/filesystem/filesystem-path-normalization'
import { ensureDefaultLocalSpace, resolveLocalSpacePaths } from '../../workspace/local-space/local-space'

function isPathStrictlyWithinDirectory(parentCanonical: string, childCanonical: string): boolean {
  const normParent = normalizeFilesystemPathForComparison(parentCanonical)
  const normChild = normalizeFilesystemPathForComparison(childCanonical)
  if (normParent === normChild) return false
  const relative = path.relative(normParent, normChild)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function tryLoadActiveConfig(): AppConfig | null {
  try {
    return loadConfig()
  } catch {
    return null
  }
}

/**
 * Checks whether `workspaceRoot` resides inside a Git repository (either a `.git`
 * directory or a worktree/submodule `.git` file). Walks ancestor directories so
 * opening a subfolder inside a monorepo still preserves Git working-tree cleanliness.
 */
export function isGitBackedWorkspaceRoot(workspaceRoot: string | undefined): boolean {
  const trimmed = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : ''
  if (!trimmed || !path.isAbsolute(trimmed)) return false
  let cursor = path.resolve(trimmed)
  while (true) {
    try {
      const gitMarker = path.join(cursor, '.git')
      if (fs.existsSync(gitMarker)) {
        return true
      }
    } catch {
      // Ignore unreadable ancestor metadata outside the workspace.
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) return false
    cursor = parent
  }
}

/**
 * Scheme B routing rule: when `outputPath` is omitted, route generated images to
 * HongBaoShu's managed Default Workspace (`.../Workspaces/Default/generated-images/`)
 * whenever the session is in `read-only` sandbox mode or bound to an external Git
 * repository. Writable non-Git folders and Default Workspace itself write locally.
 */
export function shouldRouteDefaultGeneratedImageToManagedStore(input: {
  readonly readOnlySandbox?: boolean | undefined
  readonly executionContext: Readonly<ToolExecutionContext>
}): boolean {
  if (input.readOnlySandbox) return true
  if (input.executionContext.workspaceId === DEFAULT_LOCAL_WORKSPACE_ID) return false
  return isGitBackedWorkspaceRoot(input.executionContext.workspaceRoot)
}

export interface ManagedGeneratedImageWriteLease {
  readonly context: ToolExecutionContext
  readonly target: ResolvedToolExecutionPath
  readonly workspaceRoot: string
  release(): void
}

export function issueManagedGeneratedImageWriteLease(input: {
  readonly mediaDirectory?: 'generated-images' | 'generated-videos' | 'generated-3d' | 'generated-audio'
  readonly relativeOutputPath: string
  readonly sessionId?: string | undefined
  readonly config?: AppConfig | null | undefined
}): ManagedGeneratedImageWriteLease {
  const activeConfig = input.config ?? tryLoadActiveConfig()
  const ensured = ensureDefaultLocalSpace({ config: activeConfig?.localSpace ?? null })
  const canonicalDefaultRoot = fs.realpathSync.native(path.resolve(ensured.workspace.path))
  const generatedImagesDir = path.join(canonicalDefaultRoot, input.mediaDirectory ?? 'generated-images')
  fs.mkdirSync(generatedImagesDir, { recursive: true })
  const dirLinkStats = fs.lstatSync(generatedImagesDir)
  const canonicalGeneratedImagesDir = fs.realpathSync.native(generatedImagesDir)
  if (
    !dirLinkStats.isDirectory()
    || dirLinkStats.isSymbolicLink()
    || normalizeFilesystemPathForComparison(generatedImagesDir)
      !== normalizeFilesystemPathForComparison(canonicalGeneratedImagesDir)
  ) {
    throw new Error('managed_generated_images_directory_untrusted')
  }

  const context = issueMainWorkspaceToolExecutionContext({
    workspaceId: DEFAULT_LOCAL_WORKSPACE_ID,
    rootPath: canonicalDefaultRoot,
    accessMode: 'workspace-write',
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    actor: 'user',
    persistence: 'workspace',
    revalidateRegistration: () => fs.existsSync(canonicalDefaultRoot),
  })

  try {
    const target = resolvePathWithinToolExecutionContext(context, input.relativeOutputPath, 'write')
    if (!isPathStrictlyWithinDirectory(canonicalGeneratedImagesDir, target.absolutePath)) {
      throw new Error('managed_generated_images_path_escape')
    }
    return Object.freeze({
      context,
      target,
      workspaceRoot: canonicalDefaultRoot,
      release: () => releaseMainWorkspaceToolExecutionContext(context),
    })
  } catch (error) {
    releaseMainWorkspaceToolExecutionContext(context)
    throw error
  }
}

export interface ManagedGeneratedImageReadLease {
  readonly context: ToolExecutionContext
  readonly target: ResolvedToolExecutionPath
  release(): void
}

function isGeneratedMediaRelativeRequest(rawPath: string, directory: string): boolean {
  if (path.isAbsolute(rawPath) || rawPath.includes('\0')) return false
  const posixNormalized = rawPath.replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (!posixNormalized.startsWith(directory + '/')) return false
  const segments = posixNormalized.split('/').filter(Boolean)
  return segments.length >= 2 && !segments.includes('..') && !segments.includes('.')
}

/**
 * Resolves a narrow, read-only fallback lease for previously generated images stored
 * under HongBaoShu's managed Default Workspace (`.../Workspaces/Default/generated-images/`),
 * enabling cross-turn `view_image` and `generate_image({ sourceImages })` in Git repos
 * and `read-only` sessions without opening access to arbitrary external directories.
 */
export function tryIssueManagedGeneratedImageReadLease(input: {
  readonly mediaDirectory?: 'generated-images' | 'generated-videos' | 'generated-3d' | 'generated-audio'
  readonly requestedPath: string
  readonly sessionId?: string | undefined
  readonly config?: AppConfig | null | undefined
}): ManagedGeneratedImageReadLease | null {
  const trimmed = typeof input.requestedPath === 'string' ? input.requestedPath.trim() : ''
  if (!trimmed || trimmed.includes('\0')) return null

  const isRelativeGenerated = isGeneratedMediaRelativeRequest(trimmed, input.mediaDirectory ?? 'generated-images')
  if (!path.isAbsolute(trimmed) && !isRelativeGenerated) {
    return null
  }

  const activeConfig = input.config ?? tryLoadActiveConfig()
  let defaultWorkspacePath: string
  try {
    defaultWorkspacePath = resolveLocalSpacePaths({ config: activeConfig?.localSpace ?? null }).defaultWorkspacePath
  } catch {
    return null
  }
  if (!fs.existsSync(defaultWorkspacePath)) return null

  let canonicalDefaultRoot: string
  let canonicalGeneratedImagesDir: string
  try {
    const rootLinkStats = fs.lstatSync(defaultWorkspacePath)
    canonicalDefaultRoot = fs.realpathSync.native(defaultWorkspacePath)
    if (!rootLinkStats.isDirectory() || rootLinkStats.isSymbolicLink()) return null
    const generatedImagesDir = path.join(canonicalDefaultRoot, input.mediaDirectory ?? 'generated-images')
    if (!fs.existsSync(generatedImagesDir)) return null
    const genLinkStats = fs.lstatSync(generatedImagesDir)
    canonicalGeneratedImagesDir = fs.realpathSync.native(generatedImagesDir)
    if (
      !genLinkStats.isDirectory()
      || genLinkStats.isSymbolicLink()
      || normalizeFilesystemPathForComparison(generatedImagesDir)
        !== normalizeFilesystemPathForComparison(canonicalGeneratedImagesDir)
    ) {
      return null
    }
  } catch {
    return null
  }

  const candidateLexical = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(canonicalDefaultRoot, trimmed)
  if (!fs.existsSync(candidateLexical)) return null

  let candidateCanonical: string
  try {
    const fileLinkStats = fs.lstatSync(candidateLexical)
    if (!fileLinkStats.isFile() || fileLinkStats.isSymbolicLink()) return null
    candidateCanonical = fs.realpathSync.native(candidateLexical)
    if (
      normalizeFilesystemPathForComparison(candidateLexical)
      !== normalizeFilesystemPathForComparison(candidateCanonical)
    ) {
      return null
    }
  } catch {
    return null
  }

  if (!isPathStrictlyWithinDirectory(canonicalGeneratedImagesDir, candidateCanonical)) {
    return null
  }

  const context = issueMainWorkspaceToolExecutionContext({
    workspaceId: DEFAULT_LOCAL_WORKSPACE_ID,
    rootPath: canonicalDefaultRoot,
    accessMode: 'read-only',
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    actor: 'user',
    persistence: 'workspace',
    revalidateRegistration: () => fs.existsSync(canonicalDefaultRoot),
  })

  try {
    const target = resolvePathWithinToolExecutionContext(context, candidateCanonical, 'read')
    if (!isPathStrictlyWithinDirectory(canonicalGeneratedImagesDir, target.absolutePath)) {
      releaseMainWorkspaceToolExecutionContext(context)
      return null
    }
    return Object.freeze({
      context,
      target,
      release: () => releaseMainWorkspaceToolExecutionContext(context),
    })
  } catch {
    releaseMainWorkspaceToolExecutionContext(context)
    return null
  }
}
