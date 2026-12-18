// SPDX-License-Identifier: MPL-2.0
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { finished } from 'node:stream/promises'
import { app } from 'electron'
import { documentPlatform } from '../../host/platform-composition'
import { createProductionRuntimeCommandBrokerPathResolver, createRuntimeCommandBrokerClient, RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS } from '../../tools/runtime-command/runtime-command-broker-client'
import { buildRuntimeCommandBrokerEnvironment } from '../../tools/runtime-command/runtime-command-broker-environment'

/** User preview only, after the file owner has produced an authorized private copy.
 * Model tools do not use this entry; they keep their normal permission/sandbox path.
 * The Native job owns the document converter's process tree until completion or cancellation. */
export async function runDocumentPreviewProcess(python: string, helper: string, source: string, directory: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (documentPlatform.preview === 'none') throw new Error('document_preview_platform_unsupported')
  if (documentPlatform.preview !== 'broker') {
    return runPosixDocumentPreview(python, helper, source, directory, signal)
  }
  const client = createRuntimeCommandBrokerClient({ paths: createProductionRuntimeCommandBrokerPathResolver({
    isPackaged: app.isPackaged, moduleDir: path.join(app.getAppPath(), 'electron/services'),
  }) })
  const id = randomUUID()
  let cancel: (() => void) | undefined
  try {
    const attachment = await client.start({ lifetime: 'host_owned', commandId: `runtime-command-document-preview-${id}`, executionId: `runtime-execution-${id}`, leaseToken: randomBytes(32).toString('base64'), leaseEpoch: 1,
      sandboxLaunch: { type: 'host_process_containment', schemaVersion: 1 }, terminalSession: { type: 'pipes', stdinOpen: true },
      executablePath: python, targetExecutablePath: python, argv: ['-X', 'utf8', helper, 'render', source, '--output-dir', directory, '--pdf-only'], cwd: directory,
      env: buildRuntimeCommandBrokerEnvironment({ targetAccess: 'explicit-full-access', executablePath: python, workspaceRoot: directory,
        sourceEnv: Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])) }),
      foregroundTimeoutMs: 0, backgroundLeaseMs: 0, hardSafetyTimeoutMs: 0,
      deadlineAtMs: Date.now() + RUNTIME_COMMAND_BROKER_STARTUP_TIMEOUT_MS, maxOutputBytes: 2 * 1024 * 1024,
    })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    attachment.stdout.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)))
    attachment.stderr.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)))
    const terminalFact = new Promise<number | null>((resolve, reject) => {
      const settle = (value: unknown) => {
        if (value && typeof value === 'object' && 'type' in value && value.type === 'terminal'
          && 'exitCode' in value && (value.exitCode === null || typeof value.exitCode === 'number' && Number.isInteger(value.exitCode))) resolve(value.exitCode)
        else reject(new Error('runtime_command_broker_terminal_invalid'))
      }
      attachment.on('terminal', settle); attachment.on('error', reject)
      if (attachment.terminalFact) settle(attachment.terminalFact)
    })
    cancel = () => attachment.shutdownOwner()
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    const [exitCode] = await Promise.all([terminalFact, attachment.closeStdin().catch(() => {})])
    await Promise.all([finished(attachment.stdout, { cleanup: true }), finished(attachment.stderr, { cleanup: true })])
    signal.throwIfAborted()
    return previewResult(exitCode, stdout, stderr)
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel)
    client.shutdownOwner()
  }
}

function previewResult(exitCode: number | null, stdout: Buffer[], stderr: Buffer[]): string {
  const output = Buffer.concat(stdout).toString('utf8')
  if (exitCode === 0) return output
  let reason = Buffer.concat(stderr).toString('utf8') || output
  try {
    const result: unknown = JSON.parse(output)
    if (result && typeof result === 'object' && 'error' in result && typeof result.error === 'string') reason = result.error
  } catch { /* Preserve process diagnostics. */ }
  throw new Error(`文档预览未完成，原文件未修改。${reason || `转换进程已退出（${exitCode}）。`}`)
}

async function runPosixDocumentPreview(python: string, helper: string, source: string, directory: string, signal: AbortSignal) {
  const args = ['-I', '-B', '-X', 'utf8', helper, 'render', source, '--output-dir', directory, '--pdf-only']
  const sandboxed = documentPlatform.preview === 'bubblewrap'
  // The Linux viewer only receives system libraries, the locked interpreter,
  // helpers and the Host's private input copy. Never mount the real workspace.
  const command = sandboxed ? '/usr/bin/bwrap' : python
  const argv = sandboxed ? [
    '--die-with-parent', '--new-session', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--cap-drop', 'ALL',
    '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run',
    '--ro-bind', '/usr', '/usr',
    ...['/bin', '/lib', '/lib64', '/etc/fonts', '/etc/alternatives', '/etc/libreoffice', '/etc/ld.so.cache',
      '/etc/localtime', '/etc/papersize', '/var/cache/fontconfig'].flatMap(name => ['--ro-bind-try', name, name]),
    ...[path.dirname(path.dirname(python)), path.dirname(helper), source].flatMap(name => ['--ro-bind', name, name]),
    '--bind', directory, directory, '--chdir', directory, '--', python, ...args,
  ] : args
  const child = spawn(command, argv, {
    cwd: directory, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { LANG: 'C.UTF-8', PATH: '/usr/bin:/bin', HOME: directory, TMPDIR: directory, SAL_USE_VCLPLUGIN: 'svp' },
  })
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  const cancel = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try { process.kill(-child.pid, 'SIGKILL') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL') }
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) cancel()
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    signal.throwIfAborted()
    return previewResult(code, stdout, stderr)
  } finally { signal.removeEventListener('abort', cancel) }
}
