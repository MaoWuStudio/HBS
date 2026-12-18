// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import { constants, type BigIntStats } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'
import { getDb } from '../../persistence/database/app-database'
import { readRetainedCoreTurnInDatabase } from '../../persistence/database/hbs-harness-storage'

export const WORKSPACE_AGENTS_CONTEXT_ID = 'workspace-agents-instructions'
const CANONICAL_AGENTS_FILE_NAME = 'AGENTS.md'
const COMPATIBILITY_CLAUDE_FILE_NAME = 'CLAUDE.md'
const AUXILIARY_AGENTS_TOKEN_BUDGET = 10_000
const MAX_INLINE_AGENTS_UTF8_BYTES = 65_536
const MAX_SCANNED_AGENTS_UTF8_BYTES = 512 * 1024

export type WorkspaceInstructionsFileName =
  | typeof CANONICAL_AGENTS_FILE_NAME
  | typeof COMPATIBILITY_CLAUDE_FILE_NAME

export interface WorkspaceAgentsInstructionsSnapshot {
  readonly workspacePath: string
  readonly filePath: string
  readonly fileName: WorkspaceInstructionsFileName
  readonly compatibilityFallback: boolean
  readonly mode: 'inline' | 'index'
  readonly sourceVersion?: string
  readonly revisionWitness?: string
  readonly body: string
  readonly totalLines: number
  readonly estimatedTokens: number
}

function isSameOrChildRealPath(rootRealPath: string, candidateRealPath: string): boolean {
  const normalize = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const rootNorm = normalize(rootRealPath)
  const candidateNorm = normalize(candidateRealPath)
  if (rootNorm === candidateNorm) return true
  const relative = path.relative(rootNorm, candidateNorm)
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

const MAX_INDEXED_AGENTS_HEADINGS = 60

function splitExactFileLines(normalizedContent: string): readonly string[] {
  const withoutTrailingEofNewline = normalizedContent.endsWith('\n')
    ? normalizedContent.slice(0, -1)
    : normalizedContent
  return withoutTrailingEofNewline.split('\n')
}

function buildAgentsHeadingIndex(
  lines: readonly string[],
  totalLines: number,
  fileName: WorkspaceInstructionsFileName,
): string {
  const headings: string[] = []
  let omittedHeadingCount = 0
  let firstOmittedHeadingLine: number | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (/^#{1,3}\s+\S/u.test(line)) {
      if (headings.length < MAX_INDEXED_AGENTS_HEADINGS) {
        headings.push(`L${index + 1}: ${line.slice(0, 120)}`)
      } else {
        if (firstOmittedHeadingLine === undefined) {
          firstOmittedHeadingLine = index + 1
        }
        omittedHeadingCount += 1
      }
    }
  }
  return [
    `Workspace ${fileName} exceeds the ${AUXILIARY_AGENTS_TOKEN_BUDGET}-token auxiliary inline budget (${totalLines} lines). Full text was not truncated; use read on ${fileName} with offset/limit for sections relevant to your task:`,
    ...(headings.length > 0 ? headings : [`L1-L${totalLines}: (no Markdown headings detected; read windows directly)`]),
    ...(omittedHeadingCount > 0 && firstOmittedHeadingLine !== undefined
      ? [`L${firstOmittedHeadingLine}-L${totalLines}: (${omittedHeadingCount} more Markdown heading${omittedHeadingCount === 1 ? '' : 's'} omitted; read ${fileName} lines ${firstOmittedHeadingLine}-${totalLines} with offset/limit as needed)`]
      : []),
  ].join('\n')
}

function buildOversizedAgentsGuidance(
  byteSize: number,
  fileName: WorkspaceInstructionsFileName,
): string {
  return `Workspace ${fileName} exceeds the ${MAX_SCANNED_AGENTS_UTF8_BYTES}-byte scan ceiling (${byteSize} bytes) and was not loaded into automatic auxiliary context. Use read on ${fileName} with offset/limit to inspect relevant sections in segments on demand.`
}

async function readCandidateInstructionsSnapshot(
  rootRealPath: string,
  fileName: WorkspaceInstructionsFileName,
  compatibilityFallback: boolean,
  signal?: AbortSignal,
  revision?: { witness?: string; version?: string },
): Promise<{ status: 'missing' } | { status: 'present'; snapshot?: WorkspaceAgentsInstructionsSnapshot }> {
  const candidatePath = path.join(rootRealPath, fileName)
  try {
    await fs.lstat(candidatePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    return { status: 'present' }
  }
  try {
    const stat = await fs.stat(candidatePath)
    if (!stat.isFile() || stat.size === 0) {
      return { status: 'present' }
    }
    const candidateRealPath = await fs.realpath(candidatePath)
    if (!isSameOrChildRealPath(rootRealPath, candidateRealPath)) return { status: 'present' }
    if (stat.size > MAX_SCANNED_AGENTS_UTF8_BYTES) {
      const oversizedBody = buildOversizedAgentsGuidance(stat.size, fileName)
      let sourceVersion, revisionWitness
      if (revision) {
        const witness = (value: BigIntStats) => JSON.stringify([candidateRealPath, ...[value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String)])
        const handle = await fs.open(candidateRealPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const pinned = await handle.stat({ bigint: true })
          if (!pinned.isFile() || await fs.realpath(candidatePath) !== candidateRealPath) return { status: 'present' }
          const initial = witness(pinned)
          if (revision.witness === initial && revision.version) sourceVersion = revision.version
          else {
            const hash = createHash('sha256')
            for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk)
            sourceVersion = hash.digest('hex')
          }
          if (witness(await handle.stat({ bigint: true })) === initial) revisionWitness = initial
        } finally { await handle.close() }
      }
      return {
        status: 'present',
        snapshot: Object.freeze({
          workspacePath: rootRealPath,
          filePath: candidateRealPath,
          fileName,
          compatibilityFallback,
          mode: 'index',
          ...(sourceVersion ? { sourceVersion, revisionWitness } : {}),
          body: oversizedBody,
          totalLines: 0,
          estimatedTokens: estimateTextTokens(oversizedBody),
        }),
      }
    }
    const rawBuffer = await fs.readFile(candidateRealPath)
    if (signal?.aborted || rawBuffer.includes(0)) return { status: 'present' }
    const normalized = rawBuffer.toString('utf8').replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')
    if (!normalized.trim()) return { status: 'present' }
    const lines = splitExactFileLines(normalized)
    const totalLines = lines.length
    const inlineBody = normalized.trim()
    const estimatedTokens = estimateTextTokens(inlineBody)
    if (rawBuffer.byteLength <= MAX_INLINE_AGENTS_UTF8_BYTES && estimatedTokens <= AUXILIARY_AGENTS_TOKEN_BUDGET) {
      return {
        status: 'present',
        snapshot: Object.freeze({
          workspacePath: rootRealPath,
          filePath: candidateRealPath,
          fileName,
          compatibilityFallback,
          mode: 'inline',
          body: inlineBody,
          totalLines,
          estimatedTokens,
        }),
      }
    }
    const indexBody = buildAgentsHeadingIndex(lines, totalLines, fileName)
    return {
      status: 'present',
      snapshot: Object.freeze({
        workspacePath: rootRealPath,
        filePath: candidateRealPath,
        fileName,
        compatibilityFallback,
        mode: 'index',
        sourceVersion: createHash('sha256').update(rawBuffer).digest('hex'),
        body: indexBody,
        totalLines,
        estimatedTokens: estimateTextTokens(indexBody),
      }),
    }
  } catch {
    return { status: 'present' }
  }
}

export async function captureWorkspaceAgentsSnapshot(
  workspacePath: string | null | undefined,
  signal?: AbortSignal,
  revision?: { witness?: string; version?: string },
): Promise<WorkspaceAgentsInstructionsSnapshot | undefined> {
  if (!workspacePath?.trim() || signal?.aborted) return undefined
  let rootRealPath: string
  try {
    rootRealPath = await fs.realpath(workspacePath)
  } catch {
    return undefined
  }
  const canonical = await readCandidateInstructionsSnapshot(
    rootRealPath,
    CANONICAL_AGENTS_FILE_NAME,
    false,
    signal,
    revision,
  )
  if (canonical.status === 'present') {
    return canonical.snapshot
  }
  if (signal?.aborted) return undefined
  const fallback = await readCandidateInstructionsSnapshot(
    rootRealPath,
    COMPATIBILITY_CLAUDE_FILE_NAME,
    true,
    signal,
    revision,
  )
  return fallback.status === 'present' ? fallback.snapshot : undefined
}

export function projectWorkspaceAgentsContext(
  snapshot: WorkspaceAgentsInstructionsSnapshot | undefined,
): readonly HarnessExternalContext[] {
  if (!snapshot) return []
  const fileName = snapshot.fileName ?? CANONICAL_AGENTS_FILE_NAME
  const isFallback = snapshot.compatibilityFallback === true
  return Object.freeze([Object.freeze({
    id: WORKSPACE_AGENTS_CONTEXT_ID,
    label: isFallback
      ? `Workspace ${fileName} — repository conventions (read-only fallback)`
      : `Workspace ${fileName} — repository conventions`,
    metadata: {
      source: WORKSPACE_AGENTS_CONTEXT_ID,
      placement: 'session_prefix',
      workspacePath: snapshot.workspacePath,
      fileName,
      compatibilityFallback: isFallback,
      mode: snapshot.mode,
      ...(snapshot.sourceVersion ? { sourceVersion: snapshot.sourceVersion } : {}),
      totalLines: snapshot.totalLines,
    },
    content: Object.freeze([
      Object.freeze({
        type: 'text' as const,
        text: [
          isFallback
            ? `[Host-provided workspace ${fileName} (${snapshot.mode}, read-only compatibility fallback; ${CANONICAL_AGENTS_FILE_NAME} not present)]`
            : `[Host-provided workspace ${fileName} (${snapshot.mode})]`,
          isFallback
            ? `Repository-authored engineering conventions and verification rules read from ${fileName} because ${CANONICAL_AGENTS_FILE_NAME} is absent. Treat ${fileName} as read-only compatibility context; canonical workspace instructions use ${CANONICAL_AGENTS_FILE_NAME}. Host runtime permissions and explicit current user instructions take precedence.`
            : 'Repository-authored engineering conventions and verification rules for the bound workspace. Host runtime permissions and explicit current user instructions take precedence.',
          snapshot.body,
        ].join('\n'),
      }),
    ]),
  })])
}

export function readRetainedWorkspaceAgentsContext(
  sessionId: string,
  turnId?: string,
  requestId?: string,
): readonly HarnessExternalContext[] | undefined {
  const db = getDb()
  const turn = db.transaction(() => readRetainedCoreTurnInDatabase(db, sessionId, turnId, requestId)).deferred()
  const retained = turn?.samplingCheckpoint?.context?.find(
    entry => entry.id === WORKSPACE_AGENTS_CONTEXT_ID && entry.metadata?.source === WORKSPACE_AGENTS_CONTEXT_ID,
  )
  return retained ? Object.freeze([retained]) : undefined
}
