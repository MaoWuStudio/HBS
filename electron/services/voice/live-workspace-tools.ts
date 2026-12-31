// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  loadRuntimeWebSearchProviderSettingsFromConfig,
  lookupRuntimeWebSearchSecretFromConfig,
} from '../config/config-store'
import { runInternalRuntimeWebSearch } from '../tools/web-search/runtime-web-search-executor'
import { END_VOICE_CALL_TOOL_NAME, REMAIN_SILENT_TOOL_NAME } from './live-prompts'
import type { LiveVoiceToolExecutor } from './live-voice-session-service'

async function resolveContainedWorkspacePath(workspaceRoot: string, requestedRelative: string): Promise<string> {
  const realRoot = await fs.realpath(workspaceRoot)
  const candidate = path.resolve(realRoot, requestedRelative || '.')
  const relative = path.relative(realRoot, candidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Requested path is outside the active workspace.')
  }
  let exists = false
  try {
    await fs.access(candidate)
    exists = true
  } catch {
    exists = false
  }
  if (exists) {
    const realCandidate = await fs.realpath(candidate)
    const realRel = path.relative(realRoot, realCandidate)
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('Resolved symlink points outside the active workspace.')
    }
    return realCandidate
  }
  return candidate
}

export const defaultExecuteLiveTool: LiveVoiceToolExecutor = async (toolName, args, context) => {
  if (toolName === END_VOICE_CALL_TOOL_NAME) {
    const reason = typeof args.reason === 'string' && args.reason.trim()
      ? args.reason.trim()
      : 'user_goodbye'
    return { ok: true, closing: true, reason }
  }

  if (toolName === REMAIN_SILENT_TOOL_NAME) {
    return { ok: true, silent: true }
  }

  if (toolName === 'web_search') {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return { ok: false, error: 'query is required' }
    const maxResults = typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
      ? Math.max(1, Math.min(8, Math.trunc(args.maxResults)))
      : 5
    const providerSettings = loadRuntimeWebSearchProviderSettingsFromConfig()
    const outcome = await runInternalRuntimeWebSearch({
      query,
      maxResults,
      providerSettings,
      ...(context.signal ? { signal: context.signal } : {}),
      secretResolver: ({ providerId, apiKeyRef }) =>
        lookupRuntimeWebSearchSecretFromConfig({ providerId, apiKeyRef }),
    })
    if (outcome.status !== 'completed') {
      return { ok: false, status: outcome.status, reasonCode: outcome.reasonCode, summary: outcome.safeSummary }
    }
    return {
      ok: true,
      resultCount: outcome.resultCount,
      results: outcome.results.map((item) => ({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
      })),
    }
  }

  if (!context.workspacePath) {
    return { ok: false, error: 'No workspace is bound to this conversation.' }
  }

  if (toolName === 'list_workspace_files') {
    const dirArg = typeof args.directory === 'string' && args.directory.trim() ? args.directory.trim() : '.'
    const targetDir = await resolveContainedWorkspacePath(context.workspacePath, dirArg)
    const allEntries = await fs.readdir(targetDir, { withFileTypes: true })
    const entries = allEntries.slice(0, 200)
    const truncated = allEntries.length > entries.length
    return {
      ok: true,
      directory: dirArg,
      truncated,
      totalEntries: allEntries.length,
      entries: entries.map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? 'directory' : 'file',
      })),
    }
  }

  if (toolName === 'read_workspace_file') {
    const relPath = typeof args.path === 'string' ? args.path.trim() : ''
    if (!relPath) return { ok: false, error: 'path is required' }
    const targetFile = await resolveContainedWorkspacePath(context.workspacePath, relPath)
    const stats = await fs.stat(targetFile)
    if (!stats.isFile()) return { ok: false, error: 'Requested path is not a regular file.' }
    const rawOffset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(0, Math.trunc(args.offset)) : 0
    const byteLimit = typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(64_000, Math.trunc(args.limit)))
      : 16_000
    if (rawOffset >= stats.size) {
      return {
        ok: true,
        path: relPath,
        offset: rawOffset,
        totalBytes: stats.size,
        truncated: false,
        content: '',
      }
    }
    const bytesToRead = Math.min(byteLimit, stats.size - rawOffset)
    const handle = await fs.open(targetFile, 'r')
    let sliceBuffer: Buffer
    try {
      sliceBuffer = Buffer.alloc(bytesToRead)
      const { bytesRead } = await handle.read(sliceBuffer, 0, bytesToRead, rawOffset)
      if (bytesRead < bytesToRead) {
        sliceBuffer = sliceBuffer.subarray(0, bytesRead)
      }
    } finally {
      await handle.close()
    }
    const nextOffset = rawOffset + sliceBuffer.length
    const truncated = nextOffset < stats.size
    const content = sliceBuffer.toString('utf8')
    return {
      ok: true,
      path: relPath,
      offset: rawOffset,
      totalBytes: stats.size,
      truncated,
      ...(truncated
        ? {
            nextOffset,
            continuationHint: `File read truncated at byte offset ${nextOffset} of ${stats.size}. Call read_workspace_file with { "path": ${JSON.stringify(relPath)}, "offset": ${nextOffset} } to continue reading.`,
          }
        : {}),
      content,
    }
  }

  return { ok: false, error: `Unsupported live tool: ${toolName}` }
}
