// SPDX-License-Identifier: MPL-2.0
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { resolvePathWithinToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { withCheckedHostReadableFileAsync } from '../sandbox/filesystem/host-authorized-file-read'
import { evaluateHbsTurnFilesystemPathAccess } from '../tools/permissions/turn-filesystem-access'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'

const readDescriptor = promisify(readFile)

export interface BrowserWorkspaceFileAccess {
  readonly context: ToolExecutionContext
  readonly permission: HbsTurnPermissionState
}

function readBrowserWorkspaceFile({ context, permission }: BrowserWorkspaceFileAccess, raw: string) {
  const url = new URL(raw)
  if (url.protocol !== 'file:' || !context.workspaceRoot || context.workspaceId !== permission.workspaceId
      || context.sessionId !== permission.sessionId) throw new Error('browser_workspace_file_denied')
  const filename = fileURLToPath(url)
  // Reject external paths before resolving them (including a different UNC share).
  const relative = path.relative(context.workspaceRoot, filename)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('browser_workspace_file_denied')
  const target = resolvePathWithinToolExecutionContext(context, filename, 'read')
  return withCheckedHostReadableFileAsync({ context, target, validateResolvedPath(resolved) {
    if (!resolved.insideWorkspace || evaluateHbsTurnFilesystemPathAccess({ permissionState: permission, operation: 'read', canonicalPath: resolved.absolutePath }).decision !== 'allow') {
      throw new Error('browser_workspace_file_denied')
    }
  }, read: ({ descriptor }) => readDescriptor(descriptor) })
}

/** Private OS pipe to the installed browser process. No TCP listener or web origin. */
export async function openBrowserWorkspaceFileChannel(current: () => BrowserWorkspaceFileAccess | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const token = randomBytes(32).toString('base64url')
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' || request.headers.origin !== undefined || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(403).end()
      return
    }
    try {
      request.setEncoding('utf8')
      let url = ''
      for await (const chunk of request) url += chunk
      signal.throwIfAborted()
      const access = current()
      if (!access) throw new Error('browser_workspace_file_denied')
      const bytes = await readBrowserWorkspaceFile(access, url)
      const latest = current()
      if (latest?.context !== access.context || latest.permission !== access.permission) throw new Error('browser_workspace_file_denied')
      signal.throwIfAborted()
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }).end(bytes)
    } catch {
      response.writeHead(403).end()
    }
  })
  const directory = process.platform === 'win32' ? undefined : await mkdtemp(path.join(tmpdir(), 'hbs-browser-'))
  const socketPath = directory ? path.join(directory, 'files.sock') : `\\\\.\\pipe\\hbs-browser-${randomUUID()}`
  const cleanDirectory = () => { if (directory) void rmdir(directory).catch(() => {}) }
  const close = () => { server.close(cleanDirectory); server.closeAllConnections() }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, resolve)
    })
  } catch (error) { cleanDirectory(); throw error }
  if (signal.aborted) { close(); signal.throwIfAborted() }
  signal.addEventListener('abort', close, { once: true })
  server.unref()
  return { socketPath, token }
}
