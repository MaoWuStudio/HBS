// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL,
  type ExternalFileOpenRequest,
  type ExternalFileOpenWorkspaceSnapshot,
} from '@shared/links/appResources'
import { isTransientWorkspacePath } from '@shared/workspace/workspacePathGuards'
import { WorkspaceRegistryService, type RegisteredWorkspaceSelection, type WorkspaceEntry } from '../workspace/registry/workspace-registry-service'

export const SUPPORTED_EXTERNAL_MARKDOWN_EXTENSIONS = Object.freeze([
  '.md',
  '.markdown',
  '.mdown',
  '.mkd',
  '.mdx',
] as const)

const SUPPORTED_EXTERNAL_MARKDOWN_EXTENSION_SET = new Set<string>(
  SUPPORTED_EXTERNAL_MARKDOWN_EXTENSIONS,
)

export interface ExternalFileOpenArgumentContext {
  readonly defaultApp?: boolean
  readonly execPath?: string
  readonly appPath?: string
  readonly workingDirectory?: string
  readonly platform?: NodeJS.Platform
}

export interface ExternalFileOpenRegistryPort {
  loadWorkspaces(): WorkspaceEntry[]
  registerDroppedWorkspace(selectedPath: string): Promise<RegisteredWorkspaceSelection | null>
  git(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>
}

function normalizePathForComparison(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(targetPath).replace(/[\\/]+$/gu, '')
  return platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
}

export function isSupportedExternalMarkdownFilePath(candidatePath: string): boolean {
  const trimmed = candidatePath.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  return SUPPORTED_EXTERNAL_MARKDOWN_EXTENSION_SET.has(path.extname(trimmed).toLowerCase())
}

function resolveCandidateFileArgument(
  rawArg: string,
  workingDirectory: string,
): string | null {
  const trimmed = rawArg.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  if (/^hongbaoshu:\/\//iu.test(trimmed)) return null
  if (/^file:\/\//iu.test(trimmed)) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return null
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(workingDirectory, trimmed)
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

export function extractExternalMarkdownFileArguments(
  argv: readonly string[],
  context: ExternalFileOpenArgumentContext = {},
): string[] {
  const platform = context.platform ?? process.platform
  const workingDirectory = context.workingDirectory?.trim() || process.cwd()
  const ignoredPaths = new Set<string>()
  if (context.execPath?.trim()) {
    ignoredPaths.add(normalizePathForComparison(context.execPath, platform))
  }
  if (context.appPath?.trim()) {
    ignoredPaths.add(normalizePathForComparison(context.appPath, platform))
  }

  const startIndex = context.defaultApp ? 2 : 1
  const extracted: string[] = []
  const seen = new Set<string>()
  let afterDoubleDash = false

  for (let index = startIndex; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string') continue
    if (!afterDoubleDash) {
      if (raw === '--') {
        afterDoubleDash = true
        continue
      }
      if (raw.startsWith('-')) continue
    }
    const candidate = resolveCandidateFileArgument(raw, workingDirectory)
    if (!candidate) continue
    const key = normalizePathForComparison(candidate, platform)
    if (ignoredPaths.has(key) || seen.has(key)) continue
    if (!isSupportedExternalMarkdownFilePath(candidate)) continue
    if (!isExistingRegularFile(candidate)) continue
    seen.add(key)
    extracted.push(candidate)
  }

  return extracted
}

function computeContainedRelativePath(
  rootDirectoryPath: string,
  targetFilePath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const normalizedRoot = platform === 'win32'
    ? pathImpl.resolve(rootDirectoryPath).toLocaleLowerCase()
    : pathImpl.resolve(rootDirectoryPath)
  const normalizedTarget = platform === 'win32'
    ? pathImpl.resolve(targetFilePath).toLocaleLowerCase()
    : pathImpl.resolve(targetFilePath)
  const relativeCheck = pathImpl.relative(normalizedRoot, normalizedTarget)
  if (
    !relativeCheck
    || relativeCheck === '.'
    || relativeCheck.startsWith('..')
    || pathImpl.isAbsolute(relativeCheck)
  ) {
    return null
  }
  return pathImpl.relative(pathImpl.resolve(rootDirectoryPath), pathImpl.resolve(targetFilePath)).replace(/\\/gu, '/')
}

function createDefaultRegistryPort(): ExternalFileOpenRegistryPort {
  return new WorkspaceRegistryService({
    normalizeFilesystemPathForComparison: (value) => normalizePathForComparison(value),
  })
}

function toWorkspaceSnapshot(entry: WorkspaceEntry | RegisteredWorkspaceSelection): ExternalFileOpenWorkspaceSnapshot {
  const statusEntry = entry as Partial<RegisteredWorkspaceSelection>
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    branch: entry.branch,
    ...(typeof statusEntry.isGitRepo === 'boolean' ? { isGitRepo: statusEntry.isGitRepo } : {}),
    ...(typeof statusEntry.hasChanges === 'boolean' ? { hasChanges: statusEntry.hasChanges } : {}),
    ...(typeof statusEntry.changedFiles === 'number' ? { changedFiles: statusEntry.changedFiles } : {}),
    ...(typeof statusEntry.stagedFiles === 'number' ? { stagedFiles: statusEntry.stagedFiles } : {}),
    ...(typeof statusEntry.ahead === 'number' ? { ahead: statusEntry.ahead } : {}),
    ...(typeof statusEntry.behind === 'number' ? { behind: statusEntry.behind } : {}),
    ...(typeof statusEntry.gitStatusError === 'string' ? { gitStatusError: statusEntry.gitStatusError } : {}),
  }
}

interface PendingExternalFileItem {
  readonly id: string
  readonly filePath: string
  resolved?: Promise<ExternalFileOpenRequest>
}

/**
 * Queues OS-initiated Markdown file open requests (Explorer "Open with", CLI, macOS open-file)
 * across early Main boot and delivers resolved workspace + relativePath coordinates to the trusted main frame.
 */
export class ExternalFileOpenHost {
  private pending: PendingExternalFileItem[] = []
  private readonly registry: ExternalFileOpenRegistryPort

  constructor(
    private readonly reveal: () => void,
    private readonly notify: (channel: string) => void,
    options?: {
      readonly registry?: ExternalFileOpenRegistryPort
    },
  ) {
    this.registry = options?.registry ?? createDefaultRegistryPort()
  }

  acceptFilePath(rawFilePath: unknown, workingDirectory?: string): boolean {
    if (typeof rawFilePath !== 'string') return false
    const resolved = resolveCandidateFileArgument(rawFilePath, workingDirectory?.trim() || process.cwd())
    if (!resolved || !isSupportedExternalMarkdownFilePath(resolved) || !isExistingRegularFile(resolved)) {
      return false
    }
    this.enqueuePaths([resolved])
    return true
  }

  acceptArguments(
    argv: readonly string[],
    context?: ExternalFileOpenArgumentContext,
  ): boolean {
    const files = extractExternalMarkdownFileArguments(argv, context)
    if (files.length === 0) return false
    this.enqueuePaths(files)
    return true
  }

  private enqueuePaths(filePaths: readonly string[]): void {
    let added = false
    for (const filePath of filePaths) {
      const normalizedKey = normalizePathForComparison(filePath)
      if (this.pending.some((item) => normalizePathForComparison(item.filePath) === normalizedKey)) {
        continue
      }
      this.pending.push({
        id: randomUUID(),
        filePath,
      })
      added = true
    }
    if (!added) {
      this.reveal()
      try {
        this.notify(EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL)
      } catch {
        // Window or IPC listener may not be mounted yet during early startup.
      }
      return
    }
    this.reveal()
    try {
      this.notify(EXTERNAL_FILE_OPEN_AVAILABLE_CHANNEL)
    } catch {
      // Window or IPC listener may not be mounted yet during early startup.
    }
  }

  async consume(): Promise<ExternalFileOpenRequest[]> {
    const snapshot = [...this.pending]
    const results: ExternalFileOpenRequest[] = []
    for (const item of snapshot) {
      item.resolved ??= this.resolveItem(item.id, item.filePath)
      results.push(await item.resolved)
    }
    return results
  }

  acknowledge(id: unknown): void {
    if (typeof id !== 'string') return
    this.pending = this.pending.filter((entry) => entry.id !== id)
  }

  private async resolveItem(id: string, rawFilePath: string): Promise<ExternalFileOpenRequest> {
    try {
      const canonicalFilePath = fs.realpathSync.native(path.resolve(rawFilePath))
      const stat = fs.lstatSync(canonicalFilePath)
      if (!stat.isFile() || !isSupportedExternalMarkdownFilePath(canonicalFilePath)) {
        return {
          id,
          status: 'error',
          filePath: rawFilePath,
          message: '目标路径不是可打开的 Markdown 文件。',
        }
      }

      const existingMatch = this.findDeepestContainingRegisteredWorkspace(canonicalFilePath)
      if (existingMatch) {
        return {
          id,
          status: 'ready',
          filePath: canonicalFilePath,
          relativePath: existingMatch.relativePath,
          workspace: toWorkspaceSnapshot(existingMatch.workspace),
        }
      }

      const parentDir = path.dirname(canonicalFilePath)
      const preferredRootDir = await this.resolvePreferredRootDirectory(parentDir, canonicalFilePath)
      let registered = await this.registry.registerDroppedWorkspace(preferredRootDir).catch(() => null)
      if (!registered && normalizePathForComparison(preferredRootDir) !== normalizePathForComparison(parentDir)) {
        registered = await this.registry.registerDroppedWorkspace(parentDir)
      }
      if (!registered) {
        return {
          id,
          status: 'error',
          filePath: canonicalFilePath,
          message: '无法为该 Markdown 文件准备所在目录工作区。',
        }
      }

      const relativePath = computeContainedRelativePath(registered.path, canonicalFilePath)
      if (!relativePath) {
        return {
          id,
          status: 'error',
          filePath: canonicalFilePath,
          message: '无法解析该 Markdown 文件相对于目录的路径。',
        }
      }

      return {
        id,
        status: 'ready',
        filePath: canonicalFilePath,
        relativePath,
        workspace: toWorkspaceSnapshot(registered),
      }
    } catch (error) {
      return {
        id,
        status: 'error',
        filePath: rawFilePath,
        message: error instanceof Error && error.message.trim()
          ? error.message
          : '打开外部 Markdown 文件失败。',
      }
    }
  }

  private findDeepestContainingRegisteredWorkspace(canonicalFilePath: string): {
    readonly workspace: WorkspaceEntry
    readonly relativePath: string
  } | null {
    let best: { workspace: WorkspaceEntry; relativePath: string; rootLength: number } | null = null
    for (const workspace of this.registry.loadWorkspaces()) {
      if (!workspace?.path || workspace.kind === 'worktree') continue
      let canonicalWorkspaceRoot: string
      try {
        canonicalWorkspaceRoot = fs.realpathSync.native(path.resolve(workspace.path))
      } catch {
        continue
      }
      const relativePath = computeContainedRelativePath(canonicalWorkspaceRoot, canonicalFilePath)
      if (!relativePath) continue
      if (!best || canonicalWorkspaceRoot.length > best.rootLength) {
        best = {
          workspace,
          relativePath,
          rootLength: canonicalWorkspaceRoot.length,
        }
      }
    }
    return best ? { workspace: best.workspace, relativePath: best.relativePath } : null
  }

  private async resolvePreferredRootDirectory(
    parentDir: string,
    canonicalFilePath: string,
  ): Promise<string> {
    try {
      const topLevel = await this.registry.git(parentDir, ['rev-parse', '--show-toplevel'])
      if (topLevel.exitCode !== 0 || !topLevel.stdout.trim()) {
        return parentDir
      }
      const canonicalGitRoot = fs.realpathSync.native(path.resolve(topLevel.stdout.trim()))
      if (isTransientWorkspacePath(canonicalGitRoot)) {
        return parentDir
      }
      const homeDir = os.homedir()
      if (
        homeDir
        && normalizePathForComparison(canonicalGitRoot) === normalizePathForComparison(homeDir)
        && normalizePathForComparison(parentDir) !== normalizePathForComparison(homeDir)
      ) {
        return parentDir
      }
      if (!computeContainedRelativePath(canonicalGitRoot, canonicalFilePath)) {
        return parentDir
      }
      return canonicalGitRoot
    } catch {
      return parentDir
    }
  }
}
