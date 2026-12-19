// SPDX-License-Identifier: MPL-2.0
import { existsSync, readdirSync, statSync, type Dirent } from 'fs'
import path from 'path'
import type {
  WorkspaceFileContent,
  WorkspaceFileNode,
} from '@shared/workspace/workspaceFiles'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import { isUntrackedWorkspaceGeneratedFile } from '../sidecars/workspace-generated-files'
import type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'
export type { WorkspaceFileDiff } from '@shared/workspace/workspaceFileDiff'

const MAX_WORKSPACE_DIFF_CACHE_ENTRIES = 16
const MAX_CACHED_WORKSPACE_DIFF_CHARS = 512 * 1024

export interface WorkspaceChangedFile {
  path: string
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  staged: boolean
}

export interface WorkspaceExplorerGitStatus {
  isGitRepo: boolean
  branch?: string
}

export interface WorkspaceExplorerGitResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface WorkspaceExplorerGitPort {
  getStatus(folderPath: string): Promise<WorkspaceExplorerGitStatus>
  git(cwd: string, args: string[], fullOutput?: true): Promise<WorkspaceExplorerGitResult>
}

export interface WorkspaceExplorerCodecPort {
  readFile(
    folderPath: string,
    relativePath: string,
  ): Pick<WorkspaceFileContent, 'kind' | 'content'>
}

export interface WorkspaceExplorerPathPort {
  resolveWorkspacePath(rootPath: string, relativePath: string): string
}

export interface WorkspaceExplorerServiceHost {
  git: WorkspaceExplorerGitPort
  codec: WorkspaceExplorerCodecPort
  paths: WorkspaceExplorerPathPort
}

export interface WorkspaceExplorerFileNode extends WorkspaceFileNode {
  truncated?: boolean
  children?: WorkspaceExplorerFileNode[]
}

export type WorkspaceExplorerFileTreeResult = WorkspaceExplorerFileNode[] & {
  truncated?: boolean
}

function isMissingFilesystemPathError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

export class WorkspaceExplorerService {
  private readonly maxFileTreeNodes = 200_000
  readonly defaultFileTreeMaxDepth = 64
  private readonly diffCache = new BoundedLruMap<string, WorkspaceFileDiff>(
    MAX_WORKSPACE_DIFF_CACHE_ENTRIES,
  )
  // Local runtime/profile containers are surfaced through dedicated views, not
  // the ordinary workspace file tree.
  private readonly ignoredEntries = new Set([
    '.git',
    '.config',
    '.claude',
    '.hongbaoshu',
    'node_modules',
  ])

  constructor(private readonly host: WorkspaceExplorerServiceHost) {}

  listFiles(folderPath: string, maxDepth = this.defaultFileTreeMaxDepth): WorkspaceExplorerFileTreeResult {
    let rootStats: ReturnType<typeof statSync>
    try {
      rootStats = statSync(folderPath)
    } catch (error) {
      if (isMissingFilesystemPathError(error)) {
        return []
      }
      throw error
    }
    if (!rootStats.isDirectory()) {
      throw new Error('Target is not a directory')
    }
    const safeMaxDepth = Number.isFinite(maxDepth)
      ? Math.max(1, Math.trunc(maxDepth))
      : this.defaultFileTreeMaxDepth

    const budget = {
      remaining: this.maxFileTreeNodes,
      truncated: false,
    }
    const { nodes, truncated } = this.readDirectoryTree(folderPath, folderPath, 0, safeMaxDepth, budget)
    if (truncated || budget.truncated) {
      Object.defineProperty(nodes, 'truncated', {
        value: true,
        enumerable: false,
        configurable: true,
      })
    }
    return nodes
  }

  listDirectory(folderPath: string, relativePath = ''): WorkspaceFileNode[] {
    const normalizedRelativePath = this.normalizeRelativeDirectoryPath(relativePath)
    const absolutePath = normalizedRelativePath
      ? this.host.paths.resolveWorkspacePath(folderPath, normalizedRelativePath)
      : path.resolve(folderPath)

    let stats: ReturnType<typeof statSync>
    try {
      stats = statSync(absolutePath)
    } catch (error) {
      if (isMissingFilesystemPathError(error)) {
        return []
      }
      throw error
    }

    if (!stats.isDirectory()) {
      throw new Error('Target is not a directory')
    }

    return this.readDirectoryEntries(path.resolve(folderPath), absolutePath)
  }

  async getFileDiff(folderPath: string, relativePath: string): Promise<WorkspaceFileDiff> {
    const normalizedPath = relativePath.replace(/\\/g, '/')
    const cacheKey = await this.buildFileDiffCacheKey(folderPath, normalizedPath)
    const cached = this.diffCache.get(cacheKey)
    if (cached) {
      return cached
    }

    const diffCandidates = [
      ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--unified=3', '--', normalizedPath],
      ['--literal-pathspecs', 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--unified=3', '--', normalizedPath],
    ]

    for (const args of diffCandidates) {
      const result = await this.host.git.git(folderPath, args, true)
      if (result.exitCode !== 0) {
        const errMsg = result.stderr.trim() || result.stdout.trim() || '读取 diff 失败'
        throw new Error(errMsg)
      }

      if (result.stdout.trim()) {
        const diff = this.createWorkspaceFileDiff(normalizedPath, result.stdout, cacheKey)
        this.cacheFileDiff(cacheKey, diff)
        return diff
      }
    }

    const fileStatus = await this.getFileChangeStatus(folderPath, normalizedPath)
    if (fileStatus === 'added') {
      const file = this.host.codec.readFile(folderPath, normalizedPath)
      const diff = this.createWorkspaceFileDiff(
        normalizedPath,
        file.kind === 'text'
          ? this.buildAddedFileDiff(normalizedPath, file.content)
          : this.buildBinaryAddedFileDiff(normalizedPath),
        cacheKey,
      )
      this.cacheFileDiff(cacheKey, diff)
      return diff
    }

    const diff = this.createWorkspaceFileDiff(normalizedPath, '', cacheKey)
    this.cacheFileDiff(cacheKey, diff)
    return diff
  }

  async listChangedFiles(folderPath: string): Promise<WorkspaceChangedFile[]> {
    const status = await this.host.git.getStatus(folderPath)
    if (!status.isGitRepo) {
      return []
    }

    const porcelainResult = await this.host.git.git(folderPath, ['status', '--porcelain=v1', '--untracked-files=all'], true)
    if (porcelainResult.exitCode !== 0) {
      const errMsg = porcelainResult.stderr.trim() || porcelainResult.stdout.trim() || `Git status failed with exit code ${porcelainResult.exitCode}`
      throw new Error(errMsg)
    }

    const files = new Map<string, WorkspaceChangedFile>()
    const upsertFile = (input: WorkspaceChangedFile) => {
      const existing = files.get(input.path)
      if (!existing) {
        files.set(input.path, input)
        return
      }
      files.set(input.path, {
        ...existing,
        ...input,
        additions: Math.max(existing.additions, input.additions),
        deletions: Math.max(existing.deletions, input.deletions),
        staged: existing.staged || input.staged,
      })
    }

    porcelainResult.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean)
      .forEach((line) => {
        if (line.startsWith('## ') || line.startsWith('!!')) {
          return
        }

        const indexStatus = line[0] ?? ' '
        const worktreeStatus = line[1] ?? ' '
        const rawPath = line.slice(3).trim()
        const pathCandidate = rawPath.includes(' -> ')
          ? rawPath.split(' -> ').pop()?.trim()
          : rawPath

        if (!pathCandidate) {
          return
        }

        const normalizedPath = pathCandidate.replace(/\\/g, '/')
        const combinedStatus = `${indexStatus}${worktreeStatus}`
        if (combinedStatus === '??') {
          const unquotedPath = normalizedPath.startsWith('"') && normalizedPath.endsWith('"') ? normalizedPath.slice(1, -1) : normalizedPath
          if (isUntrackedWorkspaceGeneratedFile(unquotedPath)) return
        }
        const nextStatus: WorkspaceChangedFile['status'] = combinedStatus.includes('D')
          ? 'deleted'
          : combinedStatus.includes('A') || combinedStatus.includes('?')
            ? 'added'
            : 'modified'

        upsertFile({
          path: normalizedPath,
          status: nextStatus,
          additions: 0,
          deletions: 0,
          staged: indexStatus !== ' ' && indexStatus !== '?',
        })
      })

    const statCandidates = [
      await this.host.git.git(folderPath, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '--find-renames', 'HEAD', '--'], true),
      await this.host.git.git(folderPath, ['diff', '--no-ext-diff', '--no-textconv', '--cached', '--numstat', '--find-renames', '--'], true),
      await this.host.git.git(folderPath, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '--find-renames', '--'], true),
    ]

    statCandidates
      .filter((result) => result.exitCode === 0)
      .forEach((result) => {
        result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .forEach((line) => {
            const parts = line.split('\t')
            if (parts.length < 3) {
              return
            }

            const additions = Number.parseInt(parts[0], 10)
            const deletions = Number.parseInt(parts[1], 10)
            const rawPath = parts[parts.length - 1] ?? ''
            const normalizedPath = rawPath.replace(/\\/g, '/').trim()
            if (!normalizedPath) {
              return
            }

            const existing = files.get(normalizedPath)
            upsertFile({
              path: normalizedPath,
              status: existing?.status ?? 'modified',
              additions: Number.isFinite(additions) ? additions : existing?.additions ?? 0,
              deletions: Number.isFinite(deletions) ? deletions : existing?.deletions ?? 0,
              staged: existing?.staged ?? false,
            })
          })
      })

    return [...files.values()].sort((left, right) => left.path.localeCompare(right.path))
  }

  private createWorkspaceFileDiff(pathname: string, diffText: string, cacheKey: string): WorkspaceFileDiff {
    let lineCount = diffText ? 1 : 0
    for (let index = 0; index < diffText.length; index += 1) {
      if (diffText.charCodeAt(index) === 10) lineCount += 1
    }
    return {
      path: pathname,
      diffText,
      cacheKey,
      lineCount,
      isLargeDiff: lineCount > 1500 || diffText.length > 120_000,
    }
  }

  private cacheFileDiff(cacheKey: string, diff: WorkspaceFileDiff): void {
    if (diff.diffText.length > MAX_CACHED_WORKSPACE_DIFF_CHARS) return
    this.diffCache.set(cacheKey, diff)
  }

  private async buildFileDiffCacheKey(folderPath: string, relativePath: string): Promise<string> {
    const statusResult = await this.host.git.git(folderPath, ['--literal-pathspecs', 'status', '--porcelain=v1', '--branch', '--', relativePath], true)
    const statusLine = statusResult.exitCode === 0
      ? statusResult.stdout
        .split(/\r?\n/)
        .map((entry) => entry.trimEnd())
        .filter(Boolean).join('\n') || 'clean'
      : 'status-error'
    const absolutePath = path.resolve(folderPath, relativePath)
    const fileStat = existsSync(absolutePath)
      ? statSync(absolutePath)
      : null
    const statFingerprint = fileStat
      ? `${fileStat.size}:${Math.trunc(fileStat.mtimeMs)}`
      : 'missing'
    return [path.resolve(folderPath), relativePath, statusLine, statFingerprint].join('|')
  }

  private directoryHasVisibleEntries(directoryPath: string): boolean {
    try {
      return readdirSync(directoryPath, { withFileTypes: true }).some(
        (entry) => !this.shouldIgnoreEntry(entry.name),
      )
    } catch (error) {
      return !isMissingFilesystemPathError(error)
    }
  }

  private readDirectoryTree(
    rootPath: string,
    currentPath: string,
    depth: number,
    maxDepth: number,
    budget: { remaining: number; truncated: boolean },
  ): { nodes: WorkspaceExplorerFileNode[]; truncated: boolean } {
    if (depth >= maxDepth || budget.remaining <= 0) {
      const hasMore = this.directoryHasVisibleEntries(currentPath)
      if (hasMore) {
        budget.truncated = true
      }
      return { nodes: [], truncated: hasMore }
    }

    let entries: Dirent[]
    try {
      entries = readdirSync(currentPath, { withFileTypes: true })
        .filter((entry) => !this.shouldIgnoreEntry(entry.name))
        .sort((a, b) => {
          if (a.isDirectory() && !b.isDirectory()) return -1
          if (!a.isDirectory() && b.isDirectory()) return 1
          return a.name.localeCompare(b.name)
        })
    } catch (error) {
      if (depth === 0 && !isMissingFilesystemPathError(error)) {
        throw error
      }
      return { nodes: [], truncated: false }
    }

    const nodes: WorkspaceExplorerFileNode[] = []
    let localTruncated = false
    for (const entry of entries) {
      if (budget.remaining <= 0) {
        budget.truncated = true
        localTruncated = true
        break
      }
      budget.remaining -= 1
      const absoluteEntryPath = path.join(currentPath, entry.name)
      const relativeEntryPath = path.relative(rootPath, absoluteEntryPath).replace(/\\/g, '/')

      if (entry.isDirectory()) {
        const childResult = this.readDirectoryTree(rootPath, absoluteEntryPath, depth + 1, maxDepth, budget)
        nodes.push({
          name: entry.name,
          path: relativeEntryPath,
          isFolder: true,
          children: childResult.nodes,
          ...(childResult.truncated ? { truncated: true } : {}),
        })
        if (childResult.truncated) {
          localTruncated = true
        }
        continue
      }

      nodes.push({
        name: entry.name,
        path: relativeEntryPath,
        isFolder: false,
      })
    }
    return { nodes, truncated: localTruncated }
  }

  private readDirectoryEntries(rootPath: string, currentPath: string): WorkspaceFileNode[] {
    let entries: Dirent[]
    try {
      entries = readdirSync(currentPath, { withFileTypes: true })
        .filter((entry) => !this.shouldIgnoreEntry(entry.name))
        .sort((a, b) => {
          if (a.isDirectory() && !b.isDirectory()) return -1
          if (!a.isDirectory() && b.isDirectory()) return 1
          return a.name.localeCompare(b.name)
        })
    } catch (error) {
      if (isMissingFilesystemPathError(error)) {
        return []
      }
      throw error
    }

    return entries.map((entry) => {
      const absoluteEntryPath = path.join(currentPath, entry.name)
      const relativeEntryPath = path.relative(rootPath, absoluteEntryPath).replace(/\\/g, '/')

      return {
        name: entry.name,
        path: relativeEntryPath,
        isFolder: entry.isDirectory(),
      }
    })
  }

  private shouldIgnoreEntry(name: string): boolean {
    const normalizedName = name.toLowerCase()
    if (this.ignoredEntries.has(normalizedName)) {
      return true
    }
    return false
  }

  private normalizeRelativeDirectoryPath(relativePath: string): string {
    return (typeof relativePath === 'string' ? relativePath : '')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim()
  }

  private async getFileChangeStatus(
    folderPath: string,
    relativePath: string,
  ): Promise<WorkspaceChangedFile['status'] | null> {
    const result = await this.host.git.git(folderPath, ['--literal-pathspecs', 'status', '--porcelain=v1', '--', relativePath], true)
    if (result.exitCode !== 0) {
      const errMsg = result.stderr.trim() || result.stdout.trim() || `Git status failed with exit code ${result.exitCode}`
      throw new Error(errMsg)
    }

    const line = result.stdout
      .split(/\r?\n/)
      .map((entry) => entry.trimEnd())
      .find(Boolean)

    if (!line) {
      return null
    }

    const indexStatus = line[0] ?? ' '
    const worktreeStatus = line[1] ?? ' '
    const combinedStatus = `${indexStatus}${worktreeStatus}`

    if (combinedStatus.includes('D')) {
      return 'deleted'
    }
    if (combinedStatus.includes('A') || combinedStatus.includes('?')) {
      return 'added'
    }
    return 'modified'
  }

  private buildAddedFileDiff(relativePath: string, content: string): string {
    const normalizedLines = content.split(/\r?\n/)
    const hasTrailingNewline = content.endsWith('\n')
    const effectiveLines = hasTrailingNewline
      ? normalizedLines.slice(0, -1)
      : normalizedLines

    const hunkSize = effectiveLines.length
    const header = [
      `diff --git a/${relativePath} b/${relativePath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${relativePath}`,
      `@@ -0,0 +1,${hunkSize} @@`,
    ]

    const body = effectiveLines.map((line) => `+${line}`)
    return [...header, ...body, ''].join('\n')
  }

  private buildBinaryAddedFileDiff(relativePath: string): string {
    return [
      `diff --git a/${relativePath} b/${relativePath}`,
      'new file mode 100644',
      'index 0000000..0000000',
      `Binary files /dev/null and b/${relativePath} differ`,
      '',
    ].join('\n')
  }
}
