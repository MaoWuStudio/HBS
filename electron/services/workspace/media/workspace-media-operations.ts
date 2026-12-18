// SPDX-License-Identifier: MPL-2.0
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import os from 'os'
import path from 'path'
import { hostReadableFileRevision } from '../../sandbox/filesystem/host-authorized-file-mutation'
import type { WorkspaceMediaEdit } from '@shared/workspace/mediaEdit'
import { VOICE_CHANNEL_IDS } from '@shared/contracts/voiceRouting'
import { loadConfig } from '../../config/config-store'
import { inspectConfiguredVoiceChannel, transcribeSpeech } from '../../voice/runtime-voice-service'
import {
  buildDerivedArtifactId,
  buildExtractionJobId,
  buildWorkspaceResourceId,
} from '../resources/resource-identity'
import { decideMediaCompatibility } from '@shared/workspace/mediaCompatibility'
import { buildCompatibleMediaTranscodePlan } from '@shared/workspace/mediaTranscode'
import type {
  WorkspaceBatchOperation,
  WorkspaceBatchProcessItemResult,
  WorkspaceBatchProcessResult,
  WorkspaceDocumentStructureResult,
  WorkspaceFileContent,
  WorkspaceFileDetectedKind,
  WorkspaceKeyframeExtractionResult,
  WorkspaceKeyframeMode,
  WorkspaceMediaCompatibilityResult,
  WorkspaceMediaDiagnostics,
  WorkspaceMediaTranscodeResult,
  WorkspaceTextExtractionProfile,
  WorkspaceTextExtractionResult,
} from '@shared/workspace/workspaceFiles'
import type {
  DerivedArtifactRecord,
  ExtractionJobRecord,
  ExtractionRequestedBy,
  ListDerivedArtifactsInput,
} from '@shared/workspace/workspaceResources'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import type { WorkspaceSidecarMutationPath } from '../sidecars/workspace-sidecar-authority'
import type {
  HostAuthorizedPathIdentity,
  HostReadableFileSnapshot,
} from '../files/workspace-filesystem-authority-port'
import { MediaToolingService } from './media-tooling'

/** Exact Main-owned source authority. It must never cross the preload boundary. */
export interface WorkspaceMediaAuthorizedSource {
  context: ToolExecutionContext
  target: ResolvedToolExecutionPath
  expectedIdentity: HostAuthorizedPathIdentity
  signal?: AbortSignal
}

/** Main captures each source independently before starting any batch effects. */
export type WorkspaceMediaBatchSource = Readonly<{ relativePath: string } & (
  | { source: WorkspaceMediaAuthorizedSource }
  | { error: string }
)>

type WorkspaceInspectedMediaSource = Readonly<{
  snapshotAbsolutePath: string
  sourceAbsolutePath: string
  sourceByteLength: number
  mimeType: string
  kind: WorkspaceFileContent['kind']
  resourceId: string
  signal?: AbortSignal
}>

export interface WorkspaceMediaCodecPort {
  readFileSample(absolutePath: string, maxBytes: number): Buffer
  detectMimeType(relativePath: string, sample: Buffer): string
  inferFileKind(mimeType: string): WorkspaceFileContent['kind']
}

export interface WorkspaceMediaPathPort {
  resolveWorkspacePath(rootPath: string, relativePath: string): string
  normalizeAbsolutePathForCompare(absolutePath: string): string
  isPathEqualOrDescendant(parentPath: string, candidatePath: string): boolean
}

export interface WorkspaceMediaResourceIndexPort {
  getLatestDerivedArtifact(
    resourceId: string,
    kind?: ListDerivedArtifactsInput['kind'],
  ): DerivedArtifactRecord | null
  upsertDerivedArtifact(record: DerivedArtifactRecord): void
  upsertExtractionJob(record: ExtractionJobRecord): void
}

export interface WorkspaceMediaResourcePort {
  upsertWorkspaceSourceResource(
    folderPath: string,
    relativePath: string,
    absolutePath: string,
    mimeType: string,
    kind: WorkspaceFileDetectedKind,
    byteLength: number,
  ): string
  getResourceIndexStore(): WorkspaceMediaResourceIndexPort
}

export interface WorkspaceMediaAuthorityPort {
  ensureWorkspaceSidecarDirectorySync(input: {
    workspacePath: string
    relativePath: string
    context?: ToolExecutionContext | null
  }): WorkspaceSidecarMutationPath
  resolveWorkspaceSidecarMutationPath(input: {
    workspacePath: string
    relativePath: string
    context?: ToolExecutionContext | null
  }): WorkspaceSidecarMutationPath
  revalidateWorkspaceSidecarMutationPath(
    authorized: WorkspaceSidecarMutationPath,
  ): ResolvedToolExecutionPath
  resolveHostWorkspaceWriteContext(input: {
    folderPath: string
    sessionId?: string | null
  }): ToolExecutionContext | null
  resolvePathWithinToolExecutionContext(
    context: ToolExecutionContext,
    requestedPath: unknown,
    mode: 'write',
  ): ResolvedToolExecutionPath
  revalidateResolvedToolExecutionMutationPath(
    context: ToolExecutionContext,
    resolvedPath: ResolvedToolExecutionPath,
    mode: 'write',
  ): ResolvedToolExecutionPath
  captureHostReadableFileIdentity(input: {
    context: ToolExecutionContext
    target: ResolvedToolExecutionPath
  }): HostAuthorizedPathIdentity
  createHostReadableFileSnapshot(input: {
    context: ToolExecutionContext
    source: ResolvedToolExecutionPath
    expectedSourceIdentity: HostAuthorizedPathIdentity
    fileExtension?: string
    maxBytes: number
    signal?: AbortSignal
  }): Promise<HostReadableFileSnapshot>
}

export interface WorkspaceMediaOperationsHost {
  codec: WorkspaceMediaCodecPort
  paths: WorkspaceMediaPathPort
  resources: WorkspaceMediaResourcePort
  authority: WorkspaceMediaAuthorityPort
}

export class WorkspaceMediaOperations {
  private readonly mediaTooling = new MediaToolingService()

  constructor(private readonly host: WorkspaceMediaOperationsHost) {}

  private registerSource(folderPath: string, relativePath: string, absolutePath: string, mimeType: string, kind: WorkspaceFileDetectedKind, byteLength: number): string {
    try {
      return this.host.resources.upsertWorkspaceSourceResource(folderPath, relativePath, absolutePath, mimeType, kind, byteLength)
    } catch (error) {
      console.warn('[workspace media] Source index update failed:', error)
      return buildWorkspaceResourceId({ projectPath: path.resolve(folderPath), relativePath, absolutePath, origin: 'workspace' })
    }
  }

  private updateResourceIndex(update: () => void): void {
    try { update() } catch (error) { console.warn('[workspace media] Result index update failed:', error) }
  }

  private removeStagingDirectory(directory: string): void {
    try { rmSync(directory, { recursive: true, force: true }) }
    catch (error) { console.warn('[workspace media] Staging cleanup failed:', error) }
  }

  authorizeSource(
    context: ToolExecutionContext,
    target: ResolvedToolExecutionPath,
    signal?: AbortSignal,
  ): WorkspaceMediaAuthorizedSource {
    return Object.freeze({
      context,
      target,
      ...(signal ? { signal } : {}),
      expectedIdentity: this.host.authority.captureHostReadableFileIdentity({
        context,
        target,
      }),
    })
  }

  private async withAuthorizedSourceSnapshot<T>(
    folderPath: string,
    relativePath: string,
    source: WorkspaceMediaAuthorizedSource,
    operation: (snapshotAbsolutePath: string, sourceByteLength: number) => Promise<T>,
  ): Promise<T> {
    if (!source?.context || !source.target || source.expectedIdentity?.kind !== 'file') {
      throw new Error('workspace_media_source_authority_required')
    }
    const normalizedRelativePath = relativePath.replace(/\\/gu, '/').replace(/^\.\//u, '')
    const normalizedTargetPath = source.target.scopeRelativePath.replace(/\\/gu, '/').replace(/^\.\//u, '')
    if (
      !source.target.insideWorkspace
      || normalizedTargetPath !== normalizedRelativePath
      || this.host.paths.normalizeAbsolutePathForCompare(source.target.scopeRoot)
        !== this.host.paths.normalizeAbsolutePathForCompare(folderPath)
    ) {
      throw new Error('workspace_media_source_authority_mismatch')
    }

    const snapshot = await this.host.authority.createHostReadableFileSnapshot({
      context: source.context,
      source: source.target,
      expectedSourceIdentity: source.expectedIdentity,
      fileExtension: path.extname(relativePath),
      maxBytes: Math.max(1, Number(source.expectedIdentity.byteLength)),
      ...(source.signal ? { signal: source.signal } : {}),
    })
    try {
      source.signal?.throwIfAborted()
      return await operation(snapshot.absolutePath, snapshot.byteLength)
    } finally {
      snapshot.dispose()
    }
  }

  private async withInspectedAuthorizedSource<T>(
    folderPath: string,
    relativePath: string,
    source: WorkspaceMediaAuthorizedSource,
    allowedKinds: readonly WorkspaceFileContent['kind'][],
    invalidKindMessage: string,
    operation: (input: WorkspaceInspectedMediaSource) => Promise<T>,
  ): Promise<T> {
    return await this.withAuthorizedSourceSnapshot(
      folderPath,
      relativePath,
      source,
      async (snapshotAbsolutePath, sourceByteLength) => {
        const sample = this.host.codec.readFileSample(
          snapshotAbsolutePath,
          Math.min(Math.max(sourceByteLength, 1), 8192),
        )
        const mimeType = this.host.codec.detectMimeType(relativePath, sample)
        const kind = this.host.codec.inferFileKind(mimeType)
        if (!allowedKinds.includes(kind)) throw new Error(invalidKindMessage)
        const resourceId = this.registerSource(
          folderPath,
          relativePath.replace(/\\/gu, '/'),
          source.target.absolutePath,
          mimeType,
          kind,
          sourceByteLength,
        )
        return await operation({
          snapshotAbsolutePath,
          sourceAbsolutePath: source.target.absolutePath,
          sourceByteLength,
          mimeType,
          kind,
          resourceId,
          signal: source.signal,
        })
      },
    )
  }

  private async transcodeInspectedMediaSource(
    folderPath: string,
    source: WorkspaceInspectedMediaSource & {
      kind: Extract<WorkspaceFileContent['kind'], 'audio' | 'video'>
    },
    outputContext?: ToolExecutionContext,
  ): Promise<WorkspaceMediaTranscodeResult> {
    const transcodePlan = buildCompatibleMediaTranscodePlan(source.kind)
    if (!transcodePlan) {
      const unavailable: WorkspaceMediaTranscodeResult = {
        ok: false,
        message: 'Compatible media transcode plan unavailable',
      }
      this.updateResourceIndex(() => this.recordCompatibleCopy(source.resourceId, unavailable))
      return unavailable
    }
    const output = this.resolveCompatibleCopyOutput({
      folderPath,
      sourceAbsolutePath: source.sourceAbsolutePath,
      extension: transcodePlan.extension,
      outputContext,
    })
    const stagingDirectory = this.createMediaOutputStagingDirectory()
    const stagedOutputAbsolutePath = path.join(stagingDirectory, `compatible${transcodePlan.extension}`)
    try {
      const result = await this.mediaTooling.transcodeCompatibleCopy(
        source.snapshotAbsolutePath,
        source.kind,
        stagedOutputAbsolutePath,
        source.signal,
      )
      source.signal?.throwIfAborted()
      if (!result.ok) {
        this.updateResourceIndex(() => this.recordCompatibleCopy(source.resourceId, result))
        return result
      }

      const outputAbsolutePath = this.commitCompatibleCopyStagedFile({
        stagingDirectory,
        stagedAbsolutePath: stagedOutputAbsolutePath,
        context: output.context,
        authorizedPath: output.resolved,
      })
      const normalizedResult: WorkspaceMediaTranscodeResult = {
        ...result,
        outputAbsolutePath,
        outputRelativePath: path.relative(path.resolve(folderPath), outputAbsolutePath).replace(/\\/g, '/'),
      }
      this.updateResourceIndex(() => this.recordCompatibleCopy(source.resourceId, normalizedResult))
      return normalizedResult
    } finally {
      this.removeStagingDirectory(stagingDirectory)
    }
  }

  private recordMediaDiagnostics(
    resourceId: string,
    diagnostics: WorkspaceMediaDiagnostics,
  ) {
    const resourceIndexStore = this.host.resources.getResourceIndexStore()
    const existingArtifact = resourceIndexStore.getLatestDerivedArtifact(resourceId, 'media-diagnostics')
    const artifactId = existingArtifact?.artifactId ?? buildDerivedArtifactId({
      resourceId,
      kind: 'media-diagnostics',
    })
    const timestamp = new Date().toISOString()

    resourceIndexStore.upsertDerivedArtifact({
      artifactId,
      resourceId,
      kind: 'media-diagnostics',
      format: 'json',
      producer: diagnostics.source === 'ffprobe' ? 'ffprobe' : 'runtime',
      status: diagnostics.error ? 'failed' : 'ready',
      summary: diagnostics.containerDetail
        ?? diagnostics.video?.codecLabel
        ?? diagnostics.audio?.codecLabel
        ?? null,
      metadata: diagnostics as unknown as Record<string, unknown>,
      createdAt: existingArtifact?.createdAt ?? timestamp,
      updatedAt: timestamp,
    })

    const jobId = buildExtractionJobId({
      resourceId,
      jobKind: 'probe-media',
      requestedBy: 'files-view',
      timestamp,
    })

    resourceIndexStore.upsertExtractionJob({
      jobId,
      resourceId,
      jobKind: 'probe-media',
      status: diagnostics.error ? 'failed' : 'completed',
      requestedBy: 'files-view',
      toolchain: diagnostics.source === 'ffprobe' ? 'ffprobe' : 'runtime',
      outputArtifactIds: [artifactId],
      message: diagnostics.error ?? null,
      errorMessage: diagnostics.error ?? null,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
      updatedAt: timestamp,
    })
  }

  private recordCompatibleCopy(
    resourceId: string,
    result: WorkspaceMediaTranscodeResult,
  ) {
    const resourceIndexStore = this.host.resources.getResourceIndexStore()
    const artifactId = buildDerivedArtifactId({
      resourceId,
      kind: 'compatible-copy',
      locator: result.outputRelativePath ?? result.formatLabel ?? null,
    })
    const timestamp = new Date().toISOString()

    if (result.outputAbsolutePath) {
      const stats = statSync(result.outputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId,
        resourceId,
        kind: 'compatible-copy',
        format: path.extname(result.outputAbsolutePath).toLowerCase() === '.mp3' ? 'mp3' : 'mp4',
        relativePath: result.outputRelativePath ?? null,
        absolutePath: result.outputAbsolutePath,
        byteLength: stats.size,
        producer: 'ffmpeg',
        status: 'ready',
        summary: result.formatLabel ?? result.message ?? null,
        metadata: {
          formatLabel: result.formatLabel ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
    }

    resourceIndexStore.upsertExtractionJob({
      jobId: buildExtractionJobId({
        resourceId,
        jobKind: 'create-compatible-copy',
        requestedBy: 'files-view',
        timestamp,
      }),
      resourceId,
      jobKind: 'create-compatible-copy',
      status: result.ok ? 'completed' : 'failed',
      requestedBy: 'files-view',
      toolchain: 'ffmpeg',
      outputArtifactIds: result.outputAbsolutePath ? [artifactId] : null,
      message: result.message ?? null,
      errorMessage: result.ok ? null : result.message ?? null,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
      updatedAt: timestamp,
    })
  }

  private createMediaOutputStagingDirectory(): string {
    return mkdtempSync(path.join(os.tmpdir(), 'hbs-media-output-'))
  }

  private requireStagedRegularFile(
    stagingDirectory: string,
    candidateAbsolutePath: string,
    label: string,
  ): string {
    const stagingRoot = realpathSync.native(stagingDirectory)
    const candidate = path.resolve(candidateAbsolutePath)
    if (!this.host.paths.isPathEqualOrDescendant(stagingRoot, candidate) || !existsSync(candidate)) {
      throw new Error(`${label} was not produced inside the Host staging directory`)
    }
    const linkStats = lstatSync(candidate)
    if (linkStats.isSymbolicLink()) {
      throw new Error(`${label} must not be a symbolic link or junction`)
    }
    const canonicalCandidate = realpathSync.native(candidate)
    if (!this.host.paths.isPathEqualOrDescendant(stagingRoot, canonicalCandidate)) {
      throw new Error(`${label} escaped the Host staging directory`)
    }
    const stats = statSync(canonicalCandidate)
    if (!stats.isFile() || stats.nlink > 1) {
      throw new Error(`${label} must be a singly-linked regular file`)
    }
    return canonicalCandidate
  }

  private commitWorkspaceSidecarStagedFile(input: {
    stagingDirectory: string
    stagedAbsolutePath: string
    workspacePath: string
    relativePath: string
    context: ToolExecutionContext
    authorizedPath?: WorkspaceSidecarMutationPath
  }): string {
    const stagedAbsolutePath = this.requireStagedRegularFile(
      input.stagingDirectory,
      input.stagedAbsolutePath,
      'Derived artifact',
    )
    let authorized = input.authorizedPath ?? this.host.authority.resolveWorkspaceSidecarMutationPath({
      workspacePath: input.workspacePath,
      relativePath: input.relativePath,
      context: input.context,
    })
    if (
      this.host.paths.normalizeAbsolutePathForCompare(authorized.resolved.absolutePath)
      !== this.host.paths.normalizeAbsolutePathForCompare(path.resolve(input.workspacePath, input.relativePath))
    ) {
      throw new Error('Derived artifact authority does not match its output path')
    }

    this.host.authority.revalidateWorkspaceSidecarMutationPath(authorized)
    if (authorized.identity.exists) {
      if (!authorized.identity.isFile) {
        throw new Error(`Derived artifact target is not a file: ${authorized.resolved.absolutePath}`)
      }
      rmSync(authorized.resolved.absolutePath, { force: true })
      authorized = this.host.authority.resolveWorkspaceSidecarMutationPath({
        workspacePath: input.workspacePath,
        relativePath: input.relativePath,
        context: input.context,
      })
    }
    this.host.authority.revalidateWorkspaceSidecarMutationPath(authorized)
    copyFileSync(stagedAbsolutePath, authorized.resolved.absolutePath, fsConstants.COPYFILE_EXCL)
    return authorized.resolved.absolutePath
  }

  private resolveCompatibleCopyOutput(input: {
    edit?: boolean
    folderPath: string
    sourceAbsolutePath: string
    extension: string
    outputContext?: ToolExecutionContext
  }): {
    context: ToolExecutionContext
    resolved: ResolvedToolExecutionPath
  } {
    const sourceDirectory = path.dirname(input.sourceAbsolutePath)
    const sourceBaseName = path.basename(input.sourceAbsolutePath, path.extname(input.sourceAbsolutePath))
    const normalizedExtension = input.extension.startsWith('.') ? input.extension : `.${input.extension}`
    let attempt = 0
    let outputAbsolutePath = ''
    do {
      const stem = input.edit ? '.edited' : '.workbench-compatible'
      const suffix = attempt === 0 ? stem : `${stem}-${attempt + 1}`
      outputAbsolutePath = path.join(sourceDirectory, `${sourceBaseName}${suffix}${normalizedExtension}`)
      attempt += 1
    } while (existsSync(outputAbsolutePath))

    const context = input.outputContext ?? this.host.authority.resolveHostWorkspaceWriteContext({
      folderPath: input.folderPath,
    })
    if (!context) {
      throw new Error('Compatible media output requires a Host-resolved canonical source directory')
    }
    const resolved = this.host.authority.resolvePathWithinToolExecutionContext(context, outputAbsolutePath, 'write')
    if (
      this.host.paths.normalizeAbsolutePathForCompare(path.dirname(resolved.absolutePath))
      !== this.host.paths.normalizeAbsolutePathForCompare(sourceDirectory)
      || this.host.paths.normalizeAbsolutePathForCompare(resolved.absolutePath)
        !== this.host.paths.normalizeAbsolutePathForCompare(outputAbsolutePath)
    ) {
      throw new Error('Compatible media output authority changed the adjacent output path')
    }
    return { context, resolved }
  }

  private commitCompatibleCopyStagedFile(input: {
    stagingDirectory: string
    stagedAbsolutePath: string
    context: ToolExecutionContext
    authorizedPath: ResolvedToolExecutionPath
  }): string {
    const stagedAbsolutePath = this.requireStagedRegularFile(
      input.stagingDirectory,
      input.stagedAbsolutePath,
      'Compatible media output',
    )
    const current = this.host.authority.revalidateResolvedToolExecutionMutationPath(
      input.context,
      input.authorizedPath,
      'write',
    )
    if (existsSync(current.absolutePath)) {
      throw new Error(`Compatible media output appeared after authorization: ${current.absolutePath}`)
    }
    copyFileSync(stagedAbsolutePath, current.absolutePath, fsConstants.COPYFILE_EXCL)
    return current.absolutePath
  }

  private buildDerivedTextArtifactLocation(
    folderPath: string,
    resourceId: string,
    relativePath: string,
    kind: Extract<WorkspaceTextExtractionResult['kind'], 'transcript' | 'ocr'>,
    outputContext?: ToolExecutionContext,
  ) {
    const projectPath = path.resolve(folderPath)
    const derivedDirectoryRelativePath = `.hongbaoshu/derived/${resourceId}`
    const derivedDirectory = this.host.authority.ensureWorkspaceSidecarDirectorySync({
      workspacePath: projectPath,
      relativePath: derivedDirectoryRelativePath,
      context: outputContext,
    })

    const safeBaseName = (path.basename(relativePath, path.extname(relativePath)) || resourceId)
      .replace(/[^\w.-]+/g, '_')
    const fileName = kind === 'transcript'
      ? `${safeBaseName}.transcript.txt`
      : `${safeBaseName}.ocr.txt`
    const relativeArtifactPath = `${derivedDirectoryRelativePath}/${fileName}`
    const mutationPath = this.host.authority.resolveWorkspaceSidecarMutationPath({
      workspacePath: projectPath,
      relativePath: relativeArtifactPath,
      context: derivedDirectory.context,
    })

    return {
      absolutePath: mutationPath.resolved.absolutePath,
      relativePath: relativeArtifactPath,
      mutationPath,
      directoryMutationPath: derivedDirectory,
    }
  }

  private buildDerivedSearchablePdfArtifactLocation(
    folderPath: string,
    resourceId: string,
    relativePath: string,
    outputContext?: ToolExecutionContext,
  ) {
    const projectPath = path.resolve(folderPath)
    const derivedDirectoryRelativePath = `.hongbaoshu/derived/${resourceId}`
    const derivedDirectory = this.host.authority.ensureWorkspaceSidecarDirectorySync({
      workspacePath: projectPath,
      relativePath: derivedDirectoryRelativePath,
      context: outputContext,
    })

    const safeBaseName = (path.basename(relativePath, path.extname(relativePath)) || resourceId)
      .replace(/[^\w.-]+/g, '_')
    const relativeArtifactPath = `${derivedDirectoryRelativePath}/${safeBaseName}.searchable.pdf`
    const mutationPath = this.host.authority.resolveWorkspaceSidecarMutationPath({
      workspacePath: projectPath,
      relativePath: relativeArtifactPath,
      context: derivedDirectory.context,
    })

    return {
      absolutePath: mutationPath.resolved.absolutePath,
      relativePath: relativeArtifactPath,
      mutationPath,
      directoryMutationPath: derivedDirectory,
    }
  }

  private buildDerivedKeyframeArtifactLocation(
    folderPath: string,
    resourceId: string,
    relativePath: string,
    outputContext?: ToolExecutionContext,
  ) {
    const projectPath = path.resolve(folderPath)
    const derivedDirectoryRelativePath = `.hongbaoshu/derived/${resourceId}`
    const safeBaseName = (path.basename(relativePath, path.extname(relativePath)) || resourceId)
      .replace(/[^\w.-]+/g, '_')
    const framesDirectoryRelativePath = `${derivedDirectoryRelativePath}/${safeBaseName}.keyframes`
    const manifestRelativePath = `${derivedDirectoryRelativePath}/${safeBaseName}.keyframes.json`
    const framesDirectory = this.host.authority.ensureWorkspaceSidecarDirectorySync({
      workspacePath: projectPath,
      relativePath: framesDirectoryRelativePath,
      context: outputContext,
    })
    const manifestMutationPath = this.host.authority.resolveWorkspaceSidecarMutationPath({
      workspacePath: projectPath,
      relativePath: manifestRelativePath,
      context: framesDirectory.context,
    })

    return {
      manifestAbsolutePath: manifestMutationPath.resolved.absolutePath,
      manifestRelativePath,
      framesDirectoryAbsolutePath: framesDirectory.resolved.absolutePath,
      framesDirectoryRelativePath,
      manifestMutationPath,
      framesDirectoryMutationPath: framesDirectory,
    }
  }

  private buildDerivedDocumentStructureArtifactLocation(
    folderPath: string,
    resourceId: string,
    relativePath: string,
    outputContext?: ToolExecutionContext,
  ) {
    const projectPath = path.resolve(folderPath)
    const derivedDirectoryRelativePath = `.hongbaoshu/derived/${resourceId}`
    const derivedDirectory = this.host.authority.ensureWorkspaceSidecarDirectorySync({
      workspacePath: projectPath,
      relativePath: derivedDirectoryRelativePath,
      context: outputContext,
    })
    const safeBaseName = (path.basename(relativePath, path.extname(relativePath)) || resourceId)
      .replace(/[^\w.-]+/g, '_')
    const markdownRelativePath = `${derivedDirectoryRelativePath}/${safeBaseName}.structure.md`
    const jsonRelativePath = `${derivedDirectoryRelativePath}/${safeBaseName}.structure.json`
    const resolveOutput = (candidateRelativePath: string) => this.host.authority.resolveWorkspaceSidecarMutationPath({
      workspacePath: projectPath,
      relativePath: candidateRelativePath,
      context: derivedDirectory.context,
    })
    const markdownMutationPath = resolveOutput(markdownRelativePath)
    const jsonMutationPath = resolveOutput(jsonRelativePath)

    return {
      markdownAbsolutePath: markdownMutationPath.resolved.absolutePath,
      markdownRelativePath,
      jsonAbsolutePath: jsonMutationPath.resolved.absolutePath,
      jsonRelativePath,
      markdownMutationPath,
      jsonMutationPath,
      directoryMutationPath: derivedDirectory,
    }
  }

  private recordTextExtraction(
    resourceId: string,
    result: WorkspaceTextExtractionResult,
    requestedBy: ExtractionRequestedBy,
  ) {
    const resourceIndexStore = this.host.resources.getResourceIndexStore()
    const timestamp = new Date().toISOString()
    const artifactKind = result.kind === 'transcript' ? 'transcript' : 'ocr-text'
    const jobKind = result.kind === 'transcript'
      ? 'transcribe-media'
      : (result.searchablePdfAbsolutePath || path.extname(result.sourcePath).toLowerCase() === '.pdf')
          ? 'make-searchable-pdf'
          : 'extract-ocr'
    const outputArtifactIds: string[] = []

    if (result.ok && result.outputAbsolutePath) {
      const artifactId = buildDerivedArtifactId({
        resourceId,
        kind: artifactKind,
        locator: result.outputRelativePath ?? result.outputAbsolutePath,
      })
      const stats = statSync(result.outputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId,
        resourceId,
        kind: artifactKind,
        format: 'txt',
        relativePath: result.outputRelativePath ?? null,
        absolutePath: result.outputAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.excerpt ?? result.message ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          charCount: result.charCount ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(artifactId)
    }

    if (result.ok && result.structuredOutputAbsolutePath) {
      const structuredArtifactId = buildDerivedArtifactId({
        resourceId,
        kind: artifactKind,
        locator: result.structuredOutputRelativePath ?? result.structuredOutputAbsolutePath,
      })
      const stats = statSync(result.structuredOutputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId: structuredArtifactId,
        resourceId,
        kind: artifactKind,
        format: 'json',
        relativePath: result.structuredOutputRelativePath ?? null,
        absolutePath: result.structuredOutputAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.message ?? result.excerpt ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          profile: result.profile ?? null,
          charCount: result.charCount ?? null,
          segmentCount: result.segmentCount ?? null,
          role: 'structured',
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(structuredArtifactId)
    }

    if (result.ok && result.subtitleAbsolutePath) {
      const subtitleArtifactId = buildDerivedArtifactId({
        resourceId,
        kind: 'subtitle',
        locator: result.subtitleRelativePath ?? result.subtitleAbsolutePath,
      })
      const stats = statSync(result.subtitleAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId: subtitleArtifactId,
        resourceId,
        kind: 'subtitle',
        format: 'vtt',
        relativePath: result.subtitleRelativePath ?? null,
        absolutePath: result.subtitleAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.message ?? result.excerpt ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          profile: result.profile ?? null,
          segmentCount: result.segmentCount ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(subtitleArtifactId)
    }

    if (result.ok && result.searchablePdfAbsolutePath) {
      const searchablePdfArtifactId = buildDerivedArtifactId({
        resourceId,
        kind: 'searchable-pdf',
        locator: result.searchablePdfRelativePath ?? result.searchablePdfAbsolutePath,
      })
      const stats = statSync(result.searchablePdfAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId: searchablePdfArtifactId,
        resourceId,
        kind: 'searchable-pdf',
        format: 'pdf',
        relativePath: result.searchablePdfRelativePath ?? null,
        absolutePath: result.searchablePdfAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.message ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          textOutputPath: result.outputRelativePath ?? result.outputAbsolutePath ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(searchablePdfArtifactId)
    }

    resourceIndexStore.upsertExtractionJob({
      jobId: buildExtractionJobId({
        resourceId,
        jobKind,
        requestedBy,
        timestamp,
      }),
      resourceId,
      jobKind,
      status: result.ok ? 'completed' : 'failed',
      requestedBy,
      toolchain: result.producer ?? 'runtime',
      outputArtifactIds: outputArtifactIds.length > 0 ? outputArtifactIds : null,
      message: result.message ?? null,
      errorMessage: result.ok ? null : result.message ?? null,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
      updatedAt: timestamp,
    })
  }

  private recordKeyframeExtraction(
    resourceId: string,
    result: WorkspaceKeyframeExtractionResult,
    requestedBy: ExtractionRequestedBy,
  ) {
    const resourceIndexStore = this.host.resources.getResourceIndexStore()
    const timestamp = new Date().toISOString()
    const outputArtifactIds: string[] = []

    if (result.ok && result.outputAbsolutePath) {
      const artifactId = buildDerivedArtifactId({
        resourceId,
        kind: 'keyframe-set',
        locator: result.outputRelativePath ?? result.outputAbsolutePath,
      })
      const stats = statSync(result.outputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId,
        resourceId,
        kind: 'keyframe-set',
        format: 'json',
        relativePath: result.outputRelativePath ?? null,
        absolutePath: result.outputAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.message ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          mode: result.mode,
          frameCount: result.frameCount ?? null,
          frameRelativePaths: result.frameRelativePaths ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(artifactId)
    }

    resourceIndexStore.upsertExtractionJob({
      jobId: buildExtractionJobId({
        resourceId,
        jobKind: 'extract-keyframes',
        requestedBy,
        timestamp,
      }),
      resourceId,
      jobKind: 'extract-keyframes',
      status: result.ok ? 'completed' : 'failed',
      requestedBy,
      toolchain: result.producer ?? 'runtime',
      outputArtifactIds: outputArtifactIds.length > 0 ? outputArtifactIds : null,
      message: result.message ?? null,
      errorMessage: result.ok ? null : result.message ?? null,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
      updatedAt: timestamp,
    })
  }

  private recordDocumentStructure(
    resourceId: string,
    result: WorkspaceDocumentStructureResult,
    requestedBy: ExtractionRequestedBy,
  ) {
    const resourceIndexStore = this.host.resources.getResourceIndexStore()
    const timestamp = new Date().toISOString()
    const outputArtifactIds: string[] = []

    if (result.ok && result.outputAbsolutePath) {
      const markdownArtifactId = buildDerivedArtifactId({
        resourceId,
        kind: 'doc-structure',
        locator: result.outputRelativePath ?? result.outputAbsolutePath,
      })
      const stats = statSync(result.outputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId: markdownArtifactId,
        resourceId,
        kind: 'doc-structure',
        format: 'md',
        relativePath: result.outputRelativePath ?? null,
        absolutePath: result.outputAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.excerpt ?? result.message ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          sectionCount: result.sectionCount ?? null,
          pageCount: result.pageCount ?? null,
          slideCount: result.slideCount ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(markdownArtifactId)
    }

    if (result.ok && result.structuredOutputAbsolutePath) {
      const jsonArtifactId = buildDerivedArtifactId({
        resourceId,
        kind: 'doc-structure',
        locator: result.structuredOutputRelativePath ?? result.structuredOutputAbsolutePath,
      })
      const stats = statSync(result.structuredOutputAbsolutePath)
      resourceIndexStore.upsertDerivedArtifact({
        artifactId: jsonArtifactId,
        resourceId,
        kind: 'doc-structure',
        format: 'json',
        relativePath: result.structuredOutputRelativePath ?? null,
        absolutePath: result.structuredOutputAbsolutePath,
        byteLength: stats.size,
        producer: result.producer ?? 'runtime',
        status: 'ready',
        summary: result.excerpt ?? result.message ?? null,
        metadata: {
          sourcePath: result.sourcePath,
          sectionCount: result.sectionCount ?? null,
          pageCount: result.pageCount ?? null,
          slideCount: result.slideCount ?? null,
        },
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      outputArtifactIds.push(jsonArtifactId)
    }

    resourceIndexStore.upsertExtractionJob({
      jobId: buildExtractionJobId({
        resourceId,
        jobKind: 'convert-doc-structure',
        requestedBy,
        timestamp,
      }),
      resourceId,
      jobKind: 'convert-doc-structure',
      status: result.ok ? 'completed' : 'failed',
      requestedBy,
      toolchain: result.producer ?? 'runtime',
      outputArtifactIds: outputArtifactIds.length > 0 ? outputArtifactIds : null,
      message: result.message ?? null,
      errorMessage: result.ok ? null : result.message ?? null,
      createdAt: timestamp,
      startedAt: timestamp,
      finishedAt: timestamp,
      updatedAt: timestamp,
    })
  }

  async probeMediaFile(
    folderPath: string,
    relativePath: string,
    source: WorkspaceMediaAuthorizedSource,
  ): Promise<WorkspaceMediaDiagnostics | null> {
    return await this.withAuthorizedSourceSnapshot(
      folderPath,
      relativePath,
      source,
      async (snapshotAbsolutePath, sourceByteLength) => {
        const sample = this.host.codec.readFileSample(
          snapshotAbsolutePath,
          Math.min(Math.max(sourceByteLength, 1), 8192),
        )
        const mimeType = this.host.codec.detectMimeType(relativePath, sample)
        const kind = this.host.codec.inferFileKind(mimeType)
        if (kind !== 'audio' && kind !== 'video') return null
        const resourceId = this.registerSource(
          folderPath,
          relativePath.replace(/\\/gu, '/'),
          source.target.absolutePath,
          mimeType,
          kind,
          sourceByteLength,
        )
        const diagnostics = await this.mediaTooling.probeMediaFile(
          snapshotAbsolutePath,
          kind,
          source.signal,
        )
        this.updateResourceIndex(() => this.recordMediaDiagnostics(resourceId, diagnostics))
        return diagnostics
      },
    )
  }

  async editCopy(folderPath: string, source: WorkspaceMediaAuthorizedSource, edit: WorkspaceMediaEdit): Promise<WorkspaceMediaTranscodeResult> {
    const { context, target, signal } = source
    if (hostReadableFileRevision(source.expectedIdentity) !== edit.revision) throw new Error('media_version_changed')
    return this.withInspectedAuthorizedSource(folderPath, target.scopeRelativePath, source, ['video', 'audio'], 'media_edit_invalid_source', async inspected => {
      const kind = inspected.kind === 'audio' ? 'audio' : 'video'
      const extension = kind === 'audio' || edit.action === 'extract' ? '.wav' : '.mp4'
      const output = this.resolveCompatibleCopyOutput({ folderPath, sourceAbsolutePath: inspected.sourceAbsolutePath, extension, outputContext: context, edit: true })
      const stagingDirectory = this.createMediaOutputStagingDirectory()
      const stagedAbsolutePath = path.join(stagingDirectory, 'edited' + extension)
      try {
        await this.mediaTooling.editMediaCopy(inspected.snapshotAbsolutePath, kind, edit, stagedAbsolutePath, signal)
        signal?.throwIfAborted()
        const latest = this.host.authority.captureHostReadableFileIdentity({ context, target })
        if (hostReadableFileRevision(latest) !== edit.revision) throw new Error('media_version_changed')
        const saved = this.commitCompatibleCopyStagedFile({ stagingDirectory, stagedAbsolutePath, context: output.context, authorizedPath: output.resolved })
        return { ok: true, outputRelativePath: path.relative(folderPath, saved).replace(/\\/gu, '/') }
      } finally {
        this.removeStagingDirectory(stagingDirectory)
      }
    })
  }

  async transcodeMediaCompatibleCopy(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceMediaTranscodeResult> {
    return await this.withInspectedAuthorizedSource(
      folderPath,
      relativePath,
      options.source,
      ['audio', 'video'],
      '当前仅支持音视频文件生成兼容副本',
      async (inspected) => await this.transcodeInspectedMediaSource(
        folderPath,
        inspected as WorkspaceInspectedMediaSource & {
          kind: Extract<WorkspaceFileContent['kind'], 'audio' | 'video'>
        },
        options.outputContext,
      ),
    )
  }

  async ensureMediaCompatible(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      dryRun?: boolean
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceMediaCompatibilityResult> {
    return await this.withInspectedAuthorizedSource(
      folderPath,
      relativePath,
      options.source,
      ['audio', 'video'],
      'Only audio and video files support compatibility checks',
      async (inspected) => {
        const kind = inspected.kind as Extract<WorkspaceFileContent['kind'], 'audio' | 'video'>
        const diagnostics = await this.mediaTooling.probeMediaFile(
          inspected.snapshotAbsolutePath,
          kind,
          inspected.signal,
        )
        inspected.signal?.throwIfAborted()
        this.updateResourceIndex(() => this.recordMediaDiagnostics(inspected.resourceId, diagnostics))
        const decision = decideMediaCompatibility({
          openKind: kind,
          extension: path.extname(relativePath).toLowerCase() || null,
          mimeType: inspected.mimeType,
          diagnostics,
        })

        let compatibleCopy: WorkspaceMediaTranscodeResult | null = null
        let actionTaken: 'none' | 'created-compatible-copy' = 'none'
        let ok = true
        if (decision.shouldCreateCompatibleCopy && options.dryRun !== true) {
          compatibleCopy = await this.transcodeInspectedMediaSource(
            folderPath,
            inspected as WorkspaceInspectedMediaSource & { kind: typeof kind },
            options.outputContext,
          )
          if (compatibleCopy.ok) actionTaken = 'created-compatible-copy'
          else ok = false
        }

        return {
          ok,
          sourcePath: relativePath.replace(/\\/g, '/'),
          supportLevel: decision.supportLevel,
          formatLabel: decision.formatLabel,
          recommendedAction: decision.recommendedAction,
          shouldCreateCompatibleCopy: decision.shouldCreateCompatibleCopy,
          actionTaken,
          reason: decision.reason,
          transcodePlan: decision.transcodePlan,
          diagnostics,
          compatibleCopy,
        }
      },
    )
  }

  async transcribeMedia(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'timed'>
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceTextExtractionResult> {
    return await this.withInspectedAuthorizedSource(
      folderPath,
      relativePath,
      options.source,
      ['audio', 'video'],
      'Only audio and video files support transcript extraction',
      async ({ snapshotAbsolutePath: absolutePath, resourceId }) => {
    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    const outputWorkspacePath = path.resolve(options?.outputWorkspacePath ?? folderPath)
    const output = this.buildDerivedTextArtifactLocation(
      outputWorkspacePath,
      resourceId,
      normalizedRelativePath,
      'transcript',
      options?.outputContext,
    )
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.directoryMutationPath)
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.mutationPath)
    const stagingDirectory = this.createMediaOutputStagingDirectory()
    const stagedOutputAbsolutePath = path.join(stagingDirectory, path.basename(output.absolutePath))
    try {
      let result = await this.mediaTooling.transcribeMediaFile(absolutePath, stagedOutputAbsolutePath, {
        profile: options?.profile ?? 'timed',
        signal: options.source.signal,
      })
      if (!result.ok && result.toolAvailable === false) {
        try {
          const configSnapshot = loadConfig()
          const hasCloudStt = VOICE_CHANNEL_IDS.some(
            (channelId) => Boolean(inspectConfiguredVoiceChannel(channelId, configSnapshot)?.endpoint.supportsSpeechToText),
          )
          const stats = statSync(absolutePath)
          if (hasCloudStt && stats.isFile() && stats.size > 0 && stats.size <= 25 * 1024 * 1024) {
            const mediaBytes = readFileSync(absolutePath)
            const cloud = await transcribeSpeech(
              {
                audioBase64: mediaBytes.toString('base64'),
                mimeType: 'application/octet-stream',
                fileName: path.basename(absolutePath),
              },
              {
                configSnapshot,
                signal: options.source.signal,
              },
            )
            if (cloud.ok) {
              mkdirSync(path.dirname(stagedOutputAbsolutePath), { recursive: true })
              writeFileSync(stagedOutputAbsolutePath, cloud.text, 'utf8')
              result = {
                ok: true,
                kind: 'transcript',
                sourcePath: absolutePath,
                producer: 'whisper',
                toolAvailable: true,
                profile: options?.profile ?? 'basic',
                outputAbsolutePath: stagedOutputAbsolutePath,
                text: cloud.text,
                excerpt: cloud.text.slice(0, 600),
                charCount: cloud.text.length,
                message: `Transcribed via cloud STT (${cloud.channelId ?? cloud.provider ?? 'voice'})`,
              }
            }
          }
        } catch {
          // Keep original whisper unavailable result if cloud fallback cannot run.
        }
      }
      let normalizedResult: WorkspaceTextExtractionResult = {
        ...result,
        sourcePath: normalizedRelativePath,
      }
      if (result.ok) {
        const outputAbsolutePath = this.commitWorkspaceSidecarStagedFile({
          stagingDirectory,
          stagedAbsolutePath: stagedOutputAbsolutePath,
          workspacePath: outputWorkspacePath,
          relativePath: output.relativePath,
          context: output.mutationPath.context,
          authorizedPath: output.mutationPath,
        })
        const structuredOutputRelativePath = output.relativePath.replace(/\.txt$/i, '.json')
        const subtitleRelativePath = output.relativePath.replace(/\.txt$/i, '.vtt')
        const stagedStructuredPath = stagedOutputAbsolutePath.replace(/\.txt$/i, '.json')
        const stagedSubtitlePath = stagedOutputAbsolutePath.replace(/\.txt$/i, '.vtt')
        const structuredOutputAbsolutePath = result.structuredOutputAbsolutePath
          ? this.commitWorkspaceSidecarStagedFile({
              stagingDirectory,
              stagedAbsolutePath: stagedStructuredPath,
              workspacePath: outputWorkspacePath,
              relativePath: structuredOutputRelativePath,
              context: output.mutationPath.context,
            })
          : undefined
        const subtitleAbsolutePath = result.subtitleAbsolutePath
          ? this.commitWorkspaceSidecarStagedFile({
              stagingDirectory,
              stagedAbsolutePath: stagedSubtitlePath,
              workspacePath: outputWorkspacePath,
              relativePath: subtitleRelativePath,
              context: output.mutationPath.context,
            })
          : undefined
        normalizedResult = {
          ...normalizedResult,
          outputRelativePath: output.relativePath,
          outputAbsolutePath,
          ...(structuredOutputAbsolutePath
            ? { structuredOutputRelativePath, structuredOutputAbsolutePath }
            : {}),
          ...(subtitleAbsolutePath
            ? { subtitleRelativePath, subtitleAbsolutePath }
            : {}),
        }
      }
      this.updateResourceIndex(() => this.recordTextExtraction(resourceId, normalizedResult, options?.requestedBy ?? 'files-view'))
      return normalizedResult
    } finally {
      this.removeStagingDirectory(stagingDirectory)
    }
      },
    )
  }

  async extractOcrText(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      profile?: Extract<WorkspaceTextExtractionProfile, 'basic' | 'advanced'>
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceTextExtractionResult> {
    return await this.withInspectedAuthorizedSource(
      folderPath,
      relativePath,
      options.source,
      ['image', 'pdf'],
      'Only image and PDF files currently support OCR extraction',
      async ({ snapshotAbsolutePath: absolutePath, resourceId, kind }) => {
    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    const outputWorkspacePath = path.resolve(options?.outputWorkspacePath ?? folderPath)
    const output = this.buildDerivedTextArtifactLocation(
      outputWorkspacePath,
      resourceId,
      normalizedRelativePath,
      'ocr',
      options?.outputContext,
    )
    const searchablePdf = kind === 'pdf'
      ? this.buildDerivedSearchablePdfArtifactLocation(
          outputWorkspacePath,
          resourceId,
          normalizedRelativePath,
          options?.outputContext,
        )
      : null
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.directoryMutationPath)
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.mutationPath)
    if (searchablePdf) {
      this.host.authority.revalidateWorkspaceSidecarMutationPath(searchablePdf.directoryMutationPath)
      this.host.authority.revalidateWorkspaceSidecarMutationPath(searchablePdf.mutationPath)
    }
    const stagingDirectory = this.createMediaOutputStagingDirectory()
    const stagedOutputAbsolutePath = path.join(stagingDirectory, path.basename(output.absolutePath))
    const stagedSearchablePdfAbsolutePath = searchablePdf
      ? path.join(stagingDirectory, path.basename(searchablePdf.absolutePath))
      : null
    try {
      const result = kind === 'pdf'
        ? await this.mediaTooling.extractPdfOcrText(
            absolutePath,
            stagedOutputAbsolutePath,
            stagedSearchablePdfAbsolutePath!,
            options.source.signal,
          )
        : await this.mediaTooling.extractImageOcrText(absolutePath, stagedOutputAbsolutePath, {
            profile: options?.profile ?? 'advanced',
            signal: options.source.signal,
          })
      let normalizedResult: WorkspaceTextExtractionResult = {
        ...result,
        sourcePath: normalizedRelativePath,
      }
      if (result.ok) {
        const outputAbsolutePath = this.commitWorkspaceSidecarStagedFile({
          stagingDirectory,
          stagedAbsolutePath: stagedOutputAbsolutePath,
          workspacePath: outputWorkspacePath,
          relativePath: output.relativePath,
          context: output.mutationPath.context,
          authorizedPath: output.mutationPath,
        })
        const structuredOutputRelativePath = output.relativePath.replace(/\.txt$/i, '.json')
        const stagedStructuredOutputAbsolutePath = stagedOutputAbsolutePath.replace(/\.txt$/i, '.json')
        const structuredOutputAbsolutePath = result.structuredOutputAbsolutePath
          ? this.commitWorkspaceSidecarStagedFile({
              stagingDirectory,
              stagedAbsolutePath: stagedStructuredOutputAbsolutePath,
              workspacePath: outputWorkspacePath,
              relativePath: structuredOutputRelativePath,
              context: output.mutationPath.context,
            })
          : undefined
        const searchablePdfAbsolutePath = result.searchablePdfAbsolutePath && searchablePdf && stagedSearchablePdfAbsolutePath
          ? this.commitWorkspaceSidecarStagedFile({
              stagingDirectory,
              stagedAbsolutePath: stagedSearchablePdfAbsolutePath,
              workspacePath: outputWorkspacePath,
              relativePath: searchablePdf.relativePath,
              context: searchablePdf.mutationPath.context,
              authorizedPath: searchablePdf.mutationPath,
            })
          : undefined
        normalizedResult = {
          ...normalizedResult,
          outputRelativePath: output.relativePath,
          outputAbsolutePath,
          ...(structuredOutputAbsolutePath
            ? { structuredOutputRelativePath, structuredOutputAbsolutePath }
            : {}),
          ...(searchablePdfAbsolutePath && searchablePdf
            ? {
                searchablePdfRelativePath: searchablePdf.relativePath,
                searchablePdfAbsolutePath,
              }
            : {}),
        }
      }
      this.updateResourceIndex(() => this.recordTextExtraction(resourceId, normalizedResult, options?.requestedBy ?? 'files-view'))
      return normalizedResult
    } finally {
      this.removeStagingDirectory(stagingDirectory)
    }
      },
    )
  }

  async extractKeyframes(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      mode?: WorkspaceKeyframeMode
      intervalSeconds?: number
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceKeyframeExtractionResult> {
    return await this.withInspectedAuthorizedSource(
      folderPath,
      relativePath,
      options.source,
      ['video'],
      'Only video files support keyframe extraction',
      async ({ snapshotAbsolutePath: absolutePath, resourceId }) => {
    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    const outputWorkspacePath = path.resolve(options?.outputWorkspacePath ?? folderPath)
    const output = this.buildDerivedKeyframeArtifactLocation(
      outputWorkspacePath,
      resourceId,
      normalizedRelativePath,
      options?.outputContext,
    )
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.framesDirectoryMutationPath)
    const stagingDirectory = this.createMediaOutputStagingDirectory()
    const stagedFramesDirectory = path.join(stagingDirectory, 'frames')
    try {
      const rawResult = await this.mediaTooling.extractKeyframes(absolutePath, stagedFramesDirectory, {
        mode: options?.mode ?? 'scene',
        intervalSeconds: options?.intervalSeconds,
        signal: options.source.signal,
      })
      if (!rawResult.ok) {
        const failedResult: WorkspaceKeyframeExtractionResult = {
          ...rawResult,
          sourcePath: normalizedRelativePath,
          frameAbsolutePaths: [],
          frames: [],
          frameCount: 0,
        }
        this.updateResourceIndex(() => this.recordKeyframeExtraction(resourceId, failedResult, options?.requestedBy ?? 'files-view'))
        return failedResult
      }

      this.host.authority.revalidateWorkspaceSidecarMutationPath(output.framesDirectoryMutationPath)
      const existingFrameNames = readdirSync(output.framesDirectoryAbsolutePath, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^frame-\d+\.jpg$/i.test(entry.name))
        .map((entry) => entry.name)
      const stagedFrameNames = readdirSync(stagedFramesDirectory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^frame-\d+\.jpg$/i.test(entry.name))
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
      if (stagedFrameNames.length === 0) {
        throw new Error('Keyframe helper reported success without producing staged frames')
      }
      const rawFrameByName = new Map((rawResult.frames ?? []).map((frame) => [path.basename(frame.absolutePath), frame]))
      const normalizedFrames = stagedFrameNames.map((frameName, index) => {
        const stagedAbsolutePath = path.join(stagedFramesDirectory, frameName)
        const relativePath = `${output.framesDirectoryRelativePath}/${frameName}`
        const absolutePath = this.commitWorkspaceSidecarStagedFile({
          stagingDirectory,
          stagedAbsolutePath,
          workspacePath: outputWorkspacePath,
          relativePath,
          context: output.framesDirectoryMutationPath.context,
        })
        const rawFrame = rawFrameByName.get(frameName)
        return {
          ...(rawFrame ?? {
            index: index + 1,
            timestampSeconds: 0,
            relativePath: frameName,
          }),
          absolutePath,
          relativePath: path.relative(outputWorkspacePath, absolutePath).replace(/\\/g, '/'),
        }
      })

      const currentFrameNames = new Set(stagedFrameNames)
      for (const staleFrameName of existingFrameNames.filter((name) => !currentFrameNames.has(name))) {
        const staleFrame = this.host.authority.resolveWorkspaceSidecarMutationPath({
          workspacePath: outputWorkspacePath,
          relativePath: `${output.framesDirectoryRelativePath}/${staleFrameName}`,
          context: output.framesDirectoryMutationPath.context,
        })
        this.host.authority.revalidateWorkspaceSidecarMutationPath(staleFrame)
        if (staleFrame.identity.exists) {
          if (!staleFrame.identity.isFile) {
            throw new Error(`Stale keyframe target is not a file: ${staleFrame.resolved.absolutePath}`)
          }
          rmSync(staleFrame.resolved.absolutePath, { force: true })
        }
      }

      const stagedManifestAbsolutePath = path.join(stagingDirectory, 'keyframes.json')
      writeFileSync(stagedManifestAbsolutePath, `${JSON.stringify({
        sourcePath: normalizedRelativePath,
        mode: rawResult.mode,
        frameCount: normalizedFrames.length,
        frames: normalizedFrames.map((frame) => ({
          index: frame.index,
          timestampSeconds: frame.timestampSeconds,
          relativePath: frame.relativePath,
        })),
      }, null, 2)}\n`, 'utf8')
      const outputAbsolutePath = this.commitWorkspaceSidecarStagedFile({
        stagingDirectory,
        stagedAbsolutePath: stagedManifestAbsolutePath,
        workspacePath: outputWorkspacePath,
        relativePath: output.manifestRelativePath,
        context: output.manifestMutationPath.context,
        authorizedPath: output.manifestMutationPath,
      })
      const normalizedResult: WorkspaceKeyframeExtractionResult = {
        ...rawResult,
        sourcePath: normalizedRelativePath,
        outputAbsolutePath,
        outputRelativePath: output.manifestRelativePath,
        frameAbsolutePaths: normalizedFrames.map((frame) => frame.absolutePath),
        frameRelativePaths: normalizedFrames.map((frame) => frame.relativePath),
        frames: normalizedFrames,
        frameCount: normalizedFrames.length,
      }
      this.updateResourceIndex(() => this.recordKeyframeExtraction(resourceId, normalizedResult, options?.requestedBy ?? 'files-view'))
      return normalizedResult
    } finally {
      this.removeStagingDirectory(stagingDirectory)
    }
      },
    )
  }

  async convertDocumentStructure(
    folderPath: string,
    relativePath: string,
    options: {
      source: WorkspaceMediaAuthorizedSource
      requestedBy?: ExtractionRequestedBy
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceDocumentStructureResult> {
    return await this.withAuthorizedSourceSnapshot(
      folderPath,
      relativePath,
      options.source,
      async (absolutePath, sourceByteLength) => {
    const sample = this.host.codec.readFileSample(absolutePath, Math.min(Math.max(sourceByteLength, 1), 8192))
    const mimeType = this.host.codec.detectMimeType(relativePath, sample)
    const extension = path.extname(relativePath).toLowerCase()
    const kind = extension === '.pptx'
      ? 'binary'
      : this.host.codec.inferFileKind(mimeType)
    if (kind !== 'pdf' && extension !== '.pptx') {
      throw new Error('Only PDF and PPTX files currently support document structure conversion')
    }

    const normalizedRelativePath = relativePath.replace(/\\/g, '/')
    const resourceId = this.registerSource(
      folderPath,
      normalizedRelativePath,
      options.source.target.absolutePath,
      mimeType,
      kind,
      sourceByteLength,
    )
    const outputWorkspacePath = path.resolve(options?.outputWorkspacePath ?? folderPath)
    const output = this.buildDerivedDocumentStructureArtifactLocation(
      outputWorkspacePath,
      resourceId,
      normalizedRelativePath,
      options?.outputContext,
    )
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.directoryMutationPath)
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.jsonMutationPath)
    this.host.authority.revalidateWorkspaceSidecarMutationPath(output.markdownMutationPath)
    const stagingDirectory = this.createMediaOutputStagingDirectory()
    const stagedJsonAbsolutePath = path.join(stagingDirectory, path.basename(output.jsonAbsolutePath))
    const stagedMarkdownAbsolutePath = path.join(stagingDirectory, path.basename(output.markdownAbsolutePath))
    try {
      const result = await this.mediaTooling.convertDocumentStructure(
        absolutePath,
        stagedJsonAbsolutePath,
        stagedMarkdownAbsolutePath,
        options.source.signal,
      )
      let normalizedResult: WorkspaceDocumentStructureResult = {
        ...result,
        sourcePath: normalizedRelativePath,
      }
      if (result.ok) {
        const structuredOutputAbsolutePath = this.commitWorkspaceSidecarStagedFile({
          stagingDirectory,
          stagedAbsolutePath: stagedJsonAbsolutePath,
          workspacePath: outputWorkspacePath,
          relativePath: output.jsonRelativePath,
          context: output.jsonMutationPath.context,
          authorizedPath: output.jsonMutationPath,
        })
        const outputAbsolutePath = this.commitWorkspaceSidecarStagedFile({
          stagingDirectory,
          stagedAbsolutePath: stagedMarkdownAbsolutePath,
          workspacePath: outputWorkspacePath,
          relativePath: output.markdownRelativePath,
          context: output.markdownMutationPath.context,
          authorizedPath: output.markdownMutationPath,
        })
        normalizedResult = {
          ...normalizedResult,
          outputAbsolutePath,
          outputRelativePath: output.markdownRelativePath,
          structuredOutputAbsolutePath,
          structuredOutputRelativePath: output.jsonRelativePath,
        }
      }
      this.updateResourceIndex(() => this.recordDocumentStructure(resourceId, normalizedResult, options?.requestedBy ?? 'files-view'))
      return normalizedResult
    } finally {
      this.removeStagingDirectory(stagingDirectory)
    }
      },
    )
  }

  async batchProcessResources(
    folderPath: string,
    sources: readonly WorkspaceMediaBatchSource[],
    operation: WorkspaceBatchOperation,
    options: {
      signal?: AbortSignal
      requestedBy?: ExtractionRequestedBy
      keyframeMode?: WorkspaceKeyframeMode
      intervalSeconds?: number
      outputWorkspacePath?: string
      outputContext?: ToolExecutionContext
    },
  ): Promise<WorkspaceBatchProcessResult> {
    const sourceByPath = new Map<string, WorkspaceMediaBatchSource>()
    for (const source of sources) {
      const relativePath = source.relativePath.replace(/\\/gu, '/').replace(/^\.\//u, '')
      if (sourceByPath.has(relativePath)) {
        throw new Error('workspace_media_batch_source_authority_duplicate')
      }
      sourceByPath.set(relativePath, source)
    }
    const items: WorkspaceBatchProcessItemResult[] = []

    for (const [relativePath, prepared] of sourceByPath) {
      options.signal?.throwIfAborted()
      try {
        if ('error' in prepared) throw new Error(prepared.error)
        const source = prepared.source
        switch (operation) {
          case 'ensure-media-compatible': {
            const result = await this.ensureMediaCompatible(folderPath, relativePath, {
              source,
              outputContext: options.outputContext,
            })
            items.push({
              sourcePath: relativePath,
              operation,
              ok: result.ok,
              skipped: result.ok && result.recommendedAction === 'keep-original' && result.actionTaken === 'none',
              message: result.compatibleCopy?.message ?? result.reason,
              outputRelativePath: result.compatibleCopy?.outputRelativePath,
            })
            break
          }
          case 'extract-keyframes': {
            const result = await this.extractKeyframes(folderPath, relativePath, {
              source,
              requestedBy: options.requestedBy ?? 'files-view',
              mode: options.keyframeMode ?? 'scene',
              intervalSeconds: options.intervalSeconds,
              outputWorkspacePath: options.outputWorkspacePath,
              outputContext: options.outputContext,
            })
            items.push({
              sourcePath: relativePath,
              operation,
              ok: result.ok,
              message: result.message,
              outputRelativePath: result.outputRelativePath,
            })
            break
          }
          case 'transcribe-media': {
            const result = await this.transcribeMedia(folderPath, relativePath, {
              source,
              requestedBy: options.requestedBy ?? 'files-view',
              profile: 'timed',
              outputWorkspacePath: options.outputWorkspacePath,
              outputContext: options.outputContext,
            })
            items.push({
              sourcePath: relativePath,
              operation,
              ok: result.ok,
              message: result.message,
              outputRelativePath: result.outputRelativePath,
              secondaryOutputRelativePath: result.subtitleRelativePath,
            })
            break
          }
          case 'extract-ocr': {
            const result = await this.extractOcrText(folderPath, relativePath, {
              source,
              requestedBy: options.requestedBy ?? 'files-view',
              profile: 'advanced',
              outputWorkspacePath: options.outputWorkspacePath,
              outputContext: options.outputContext,
            })
            items.push({
              sourcePath: relativePath,
              operation,
              ok: result.ok,
              message: result.message,
              outputRelativePath: result.outputRelativePath,
              secondaryOutputRelativePath: result.structuredOutputRelativePath ?? result.searchablePdfRelativePath,
            })
            break
          }
          case 'convert-doc-structure': {
            const result = await this.convertDocumentStructure(folderPath, relativePath, {
              source,
              requestedBy: options.requestedBy ?? 'files-view',
              outputWorkspacePath: options.outputWorkspacePath,
              outputContext: options.outputContext,
            })
            items.push({
              sourcePath: relativePath,
              operation,
              ok: result.ok,
              message: result.message,
              outputRelativePath: result.outputRelativePath,
              secondaryOutputRelativePath: result.structuredOutputRelativePath,
            })
            break
          }
          default:
            items.push({
              sourcePath: relativePath,
              operation,
              ok: false,
              skipped: true,
              message: 'unsupported batch operation',
            })
        }
      } catch (error) {
        options.signal?.throwIfAborted()
        items.push({
          sourcePath: relativePath,
          operation,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }

    const succeeded = items.filter((item) => item.ok).length
    const skipped = items.filter((item) => item.skipped).length
    const failed = items.length - succeeded - skipped
    return {
      ok: failed === 0,
      operation,
      total: items.length,
      succeeded,
      failed,
      skipped,
      items,
    }
  }

}
