// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import {
  getPlanMutationAuthorityPort,
  readCurrentPlanProjectAuthority,
  type PlanAuthorizedPathIdentity,
} from './plan-mutation-authority-port'

export type PlanProjectFilesystemAuthority = Readonly<{
  projectPath: string
  sessionId?: string
  executionContext?: ToolExecutionContext
}>

export type PlanSelectedFile = Readonly<{
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  identity: PlanAuthorizedPathIdentity
}>

export function isMissingPlanProjectPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function normalizePathKey(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/u, '')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized
}

function isPathWithin(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

export function withPlanProjectFilesystemAuthority<T>(
  authority: PlanProjectFilesystemAuthority,
  mode: 'read' | 'write' | 'manage',
  work: (context: ToolExecutionContext, projectPath: string) => T,
): T {
  const projectPath = authority.projectPath.trim()
  if (!projectPath) throw new Error('plan_project_filesystem_authority_required')
  const authorityPort = getPlanMutationAuthorityPort()
  const scopedAuthority = readCurrentPlanProjectAuthority()
  const scopedMatches = scopedAuthority
    && normalizePathKey(scopedAuthority.projectPath) === normalizePathKey(projectPath)
  if (scopedAuthority && !scopedMatches) {
    throw new Error('plan_project_authority_scope_mismatch')
  }
  const suppliedContext = authority.executionContext
    ?? (scopedMatches ? scopedAuthority.context : null)
  const executionContext = suppliedContext
    ?? authorityPort.resolveHostWorkspaceWriteContext({
      folderPath: projectPath,
      ...(authority.sessionId ? { sessionId: authority.sessionId } : {}),
    })
  const ownsContext = !suppliedContext
  if (!executionContext) {
    throw new Error(`Plan project path binding is unavailable: ${projectPath}`)
  }
  const release = () => { if (ownsContext) authorityPort.releaseHostWorkspaceWriteContext(executionContext) }

  try {
    const projectRoot = authorityPort.resolvePathWithinToolExecutionContext(
      executionContext,
      projectPath,
      mode,
    )
    if (
      !projectRoot.insideWorkspace
      || normalizePathKey(projectRoot.absolutePath) !== normalizePathKey(projectPath)
      || normalizePathKey(projectRoot.scopeRoot) !== normalizePathKey(projectPath)
    ) {
      throw new Error(`Plan project storage requires an exact canonical project root: ${projectPath}`)
    }
    const result = work(executionContext, projectRoot.absolutePath)
    if (result instanceof Promise) return result.finally(release) as T
    release()
    return result
  } catch (error) {
    release()
    throw error
  }
}

function resolveAuthorizedTarget(
  context: ToolExecutionContext,
  projectPath: string,
  targetPath: string,
  mode: 'read' | 'write' | 'manage',
): ResolvedToolExecutionPath {
  const authorityPort = getPlanMutationAuthorityPort()
  const lexicalTargetPath = path.resolve(targetPath)
  const target = authorityPort.resolvePathWithinToolExecutionContext(context, lexicalTargetPath, mode)
  if (
    normalizePathKey(target.absolutePath) !== normalizePathKey(lexicalTargetPath)
    || !isPathWithin(projectPath, target.absolutePath)
  ) throw new Error(`Plan storage target escapes its authorized project root: ${targetPath}`)
  return target
}

function captureFileIdentity(
  context: ToolExecutionContext,
  target: ResolvedToolExecutionPath,
): PlanAuthorizedPathIdentity | null {
  try {
    return getPlanMutationAuthorityPort().captureHostAuthorizedPathIdentity({
      context,
      target,
      allowedKinds: ['file'],
    })
  } catch (error) {
    if (isMissingPlanProjectPathError(error)) return null
    throw error
  }
}

export function readPlanProjectFile(
  authority: PlanProjectFilesystemAuthority,
  targetPath: string,
) {
  return withPlanProjectFilesystemAuthority(authority, 'read', (context, projectPath) => {
    try {
      const target = resolveAuthorizedTarget(context, projectPath, targetPath, 'read')
      return getPlanMutationAuthorityPort().readHostAuthorizedFile({ context, target })
    } catch (error) {
      if (isMissingPlanProjectPathError(error)) return null
      throw error
    }
  })
}

export function inspectPlanProjectFile(
  authority: PlanProjectFilesystemAuthority,
  targetPath: string,
) {
  return withPlanProjectFilesystemAuthority(authority, 'read', (context, projectPath) => {
    try {
      const target = resolveAuthorizedTarget(context, projectPath, targetPath, 'read')
      return getPlanMutationAuthorityPort().inspectHostAuthorizedFile({ context, target })
    } catch (error) {
      if (isMissingPlanProjectPathError(error)) return null
      throw error
    }
  })
}

export function listPlanProjectDirectory(
  authority: PlanProjectFilesystemAuthority,
  targetPath: string,
) {
  return withPlanProjectFilesystemAuthority(authority, 'read', (context, projectPath) => {
    const target = resolveAuthorizedTarget(context, projectPath, targetPath, 'read')
    return getPlanMutationAuthorityPort().listHostAuthorizedDirectory({ context, target })
  })
}

export function writePlanProjectFile(
  authority: PlanProjectFilesystemAuthority,
  targetPath: string,
  content: string | Buffer,
) {
  return withPlanProjectFilesystemAuthority(authority, 'write', (context, projectPath) => {
    const authorityPort = getPlanMutationAuthorityPort()
    const parent = resolveAuthorizedTarget(context, projectPath, path.dirname(targetPath), 'write')
    authorityPort.ensureHostAuthorizedDirectoryTree({ context, target: parent })
    const target = resolveAuthorizedTarget(context, projectPath, targetPath, 'write')
    const result = authorityPort.writeHostAuthorizedFile({
      context,
      target,
      expectedIdentity: captureFileIdentity(context, target),
      content,
    })
    return { absolutePath: target.absolutePath, byteLength: result.byteLength }
  })
}

type UniquePlanFileInput<Content> = {
  authority: PlanProjectFilesystemAuthority
  targetDir: string
  fileName: string
  content: Content
}

type WrittenPlanFile = { absolutePath: string; byteLength: number }
const pendingPlanFiles = new Set<string>()

export function writeUniquePlanProjectFile(input: UniquePlanFileInput<Buffer>): WrittenPlanFile
export function writeUniquePlanProjectFile(input: UniquePlanFileInput<PlanSelectedFile>): Promise<WrittenPlanFile>
export function writeUniquePlanProjectFile(input: UniquePlanFileInput<Buffer | PlanSelectedFile>) {
  const extension = path.extname(input.fileName)
  const baseName = extension ? input.fileName.slice(0, -extension.length) : input.fileName
  return withPlanProjectFilesystemAuthority(input.authority, 'write', (context, projectPath) => {
    const authorityPort = getPlanMutationAuthorityPort()
    const directory = resolveAuthorizedTarget(context, projectPath, input.targetDir, 'write')
    authorityPort.ensureHostAuthorizedDirectoryTree({ context, target: directory })

    for (let counter = 0; ; counter += 1) {
      const candidateName = counter === 0
        ? input.fileName
        : `${baseName}-${counter}${extension}`
      const target = resolveAuthorizedTarget(
        context,
        projectPath,
        path.join(directory.absolutePath, candidateName),
        'write',
      )
      const key = normalizePathKey(target.absolutePath)
      if (pendingPlanFiles.has(key) || captureFileIdentity(context, target)) continue
      if (Buffer.isBuffer(input.content)) {
        const result = authorityPort.writeHostAuthorizedFile({ context, target, expectedIdentity: null, content: input.content })
        return { absolutePath: target.absolutePath, byteLength: result.byteLength }
      }
      pendingPlanFiles.add(key)
      return authorityPort.copyHostAuthorizedFileAsync({
        context, target, expectedTargetIdentity: null,
        sourceContext: input.content.context, source: input.content.target, expectedSourceIdentity: input.content.identity,
      }).then(result => ({ absolutePath: target.absolutePath, byteLength: result.byteLength }))
        .finally(() => pendingPlanFiles.delete(key))
    }
  })
}

export function removePlanProjectPath(input: {
  authority: PlanProjectFilesystemAuthority
  targetPath: string
  recursive?: boolean
}): void {
  withPlanProjectFilesystemAuthority(input.authority, 'write', (context, projectPath) => {
    const authorityPort = getPlanMutationAuthorityPort()
    const target = resolveAuthorizedTarget(context, projectPath, input.targetPath, 'write')
    let expectedIdentity: PlanAuthorizedPathIdentity
    try {
      expectedIdentity = authorityPort.captureHostAuthorizedPathIdentity({
        context,
        target,
        allowedKinds: input.recursive ? ['file', 'directory'] : ['file'],
      })
    } catch (error) {
      if (isMissingPlanProjectPathError(error)) return
      throw error
    }
    authorityPort.removeHostAuthorizedPath({ context, target, expectedIdentity })
  })
}

export function issuePlanProjectMediaPreviewUrl(
  authority: PlanProjectFilesystemAuthority,
  targetPath: string,
): string {
  return withPlanProjectFilesystemAuthority(authority, 'read', (context, projectPath) => {
    const target = resolveAuthorizedTarget(context, projectPath, targetPath, 'read')
    return getPlanMutationAuthorityPort().issueHostAuthorizedMediaPreviewUrl({ context, target })
  })
}
