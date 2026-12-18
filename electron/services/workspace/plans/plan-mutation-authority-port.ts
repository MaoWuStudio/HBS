// SPDX-License-Identifier: MPL-2.0
import { AsyncLocalStorage } from 'node:async_hooks'

import type {
  ResolvedToolExecutionPath,
  ToolFilesystemOperation,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'

export type PlanProjectAuthorityBinding = Readonly<{
  context: ToolExecutionContext
  projectPath: string
}>

const planProjectAuthorityScope = new AsyncLocalStorage<PlanProjectAuthorityBinding>()

export function runWithPlanProjectAuthority<T>(
  binding: PlanProjectAuthorityBinding,
  work: () => T,
): T {
  return planProjectAuthorityScope.run(Object.freeze({ ...binding }), work)
}

export function readCurrentPlanProjectAuthority(): PlanProjectAuthorityBinding | null {
  return planProjectAuthorityScope.getStore() ?? null
}

export type PlanAuthorizedPathIdentity = Readonly<{
  deviceId: string
  fileId: string
  birthtimeNs: string
  modifiedAtNs: string
  byteLength: string
  linkCount: string
  mode?: string
  kind: 'file' | 'directory'
}>

export type PlanAuthorizedDirectoryEntry = Readonly<{
  name: string
  kind: 'file' | 'directory'
  byteLength: number
  modifiedAtMs: number
}>

export interface PlanMutationAuthorityPort {
  resolveHostWorkspaceWriteContext(input: Readonly<{
    folderPath: string
    sessionId?: string | null
  }>): ToolExecutionContext | null
  resolvePathWithinToolExecutionContext(
    context: ToolExecutionContext,
    requestedPath: unknown,
    mode?: ToolFilesystemOperation,
  ): ResolvedToolExecutionPath
  releaseHostWorkspaceWriteContext(context: ToolExecutionContext): void
  ensureHostAuthorizedDirectoryTree(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }>): void
  captureHostAuthorizedPathIdentity(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    allowedKinds?: readonly PlanAuthorizedPathIdentity['kind'][]
  }>): PlanAuthorizedPathIdentity
  readHostAuthorizedFile(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }>): Readonly<{
    content: Buffer
    byteLength: number
    modifiedAtMs: number
  }>
  inspectHostAuthorizedFile(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }>): Readonly<{
    byteLength: number
    modifiedAtMs: number
  }>
  listHostAuthorizedDirectory(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }>): readonly PlanAuthorizedDirectoryEntry[]
  writeHostAuthorizedFile(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: PlanAuthorizedPathIdentity | null
    content: string | Buffer
  }>): Readonly<{ created: boolean; byteLength: number }>
  copyHostAuthorizedFileAsync(input: Readonly<{
    context: ToolExecutionContext
    sourceContext: ToolExecutionContext
    source: ResolvedToolExecutionPath
    target: ResolvedToolExecutionPath
    expectedSourceIdentity: PlanAuthorizedPathIdentity
    expectedTargetIdentity: null
  }>): Promise<Readonly<{ byteLength: number }>>
  removeHostAuthorizedPath(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
    expectedIdentity: PlanAuthorizedPathIdentity
  }>): void
  issueHostAuthorizedMediaPreviewUrl(input: Readonly<{
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }>): string
}

let installedPort: PlanMutationAuthorityPort | null = null

export function installPlanMutationAuthorityPort(
  port: PlanMutationAuthorityPort,
): () => void {
  if (installedPort) {
    throw new Error('Plan mutation authority port is already installed')
  }
  const previousPort = installedPort
  installedPort = port
  return () => {
    if (installedPort === port) installedPort = previousPort
  }
}

export function getPlanMutationAuthorityPort(): PlanMutationAuthorityPort {
  if (!installedPort) {
    throw new Error('Plan mutation authority port has not been installed')
  }
  return installedPort
}
