// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { documentPlatform } from '../../host/platform-composition'
import type { DocumentRuntimeReady, DocumentRendererReady } from './document-runtime'

interface DocumentRuntimeBackend {
  ensure(workspacePath?: string): Promise<DocumentRuntimeReady>
  ensureRenderer(): Promise<DocumentRendererReady>
}

export function createDocumentRuntimeBackend(root: string, preparationScripts: string, components: string): DocumentRuntimeBackend {
  switch (documentPlatform.runtime) {
    case 'managed': return new WindowsDocumentRuntime(root, preparationScripts, components)
    case 'bundled': return new BundledDocumentRuntime(components, preparationScripts, documentPlatform)
    case 'unsupported': return {
      async ensure() { throw new Error('当前文档运行环境准备程序需要 Windows Host。') },
      async ensureRenderer() { throw new Error('当前托管 Collabora Office 组件需要 Windows Host。') },
    }
  }
}

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Only packaged Python and the system installation of LibreOffice. Never
 * select an executable from the workspace, settings or inherited PATH. */
class BundledDocumentRuntime implements DocumentRuntimeBackend {
  constructor(
    private readonly components: string,
    private readonly preparationScripts: string,
    private readonly platform: Extract<typeof documentPlatform, { runtime: 'bundled' }>,
  ) {}

  async ensure(): Promise<DocumentRuntimeReady> {
    const platform = this.platform.target
    const root = path.join(this.components, platform)
    const record: unknown = JSON.parse(await fs.readFile(path.join(root, 'hbs-runtime.json'), 'utf8'))
    if (!record || typeof record !== 'object' || !('platform' in record) || record.platform !== platform
      || !('pythonVersion' in record) || typeof record.pythonVersion !== 'string' || !/^3\.\d+\.\d+$/u.test(record.pythonVersion)) {
      throw new Error('随包文档运行环境与当前平台不匹配。')
    }
    const python = path.join(root, 'bin', 'python' + record.pythonVersion.split('.').slice(0, 2).join('.'))
    if (!(await fs.lstat(python)).isFile()) throw new Error('随包 Python 不可用。')
    await fs.access(python, fs.constants.X_OK)
    return { status: 'ready', python, root, helpersDirectory: this.preparationScripts, pythonVersion: record.pythonVersion, reused: true }
  }

  async ensureRenderer(): Promise<DocumentRendererReady> {
    const executable = this.platform.office
    const canonical = await fs.realpath(executable).catch(() => {
      throw new Error('未找到 LibreOffice。安装 LibreOffice 后即可使用版式预览与表格重算。')
    })
    const root = path.dirname(canonical)
    const version = await new Promise<string>((resolve, reject) => {
      execFile(executable, ['--version'], {
        cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', SAL_USE_VCLPLUGIN: 'svp' },
      }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
    })
    if (!version) throw new Error('无法确认 LibreOffice 版本。')
    const fingerprint = createHash('sha256').update(version).update(await sha256(canonical)).digest('hex')
    return { status: 'ready', root, executable, version, fingerprint }
  }
}

function preparationMessage(output: string, fallback: string): string {
  const line = output.trim().split(/\r?\n/u).at(-1)
  if (line) {
    try {
      const value: unknown = JSON.parse(line)
      if (value && typeof value === 'object' && 'status' in value && value.status === 'failed' && 'error' in value && typeof value.error === 'string') return value.error
    } catch { /* Preserve non-JSON diagnostics from PowerShell itself. */ }
  }
  return output.trim() || fallback
}

class WindowsDocumentRuntime implements DocumentRuntimeBackend {
  constructor(
    private readonly root: string,
    private readonly preparationScripts: string,
    private readonly components: string,
  ) {}

  async ensureRenderer(): Promise<DocumentRendererReady> {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.preparationScripts, 'prepare-collabora.ps1'), '-RuntimeDirectory', this.root, '-ComponentDirectory', this.components],
        { windowsHide: true, encoding: 'utf8' }, (error, output, stderr) => {
          if (error) reject(new Error(`文档渲染组件准备失败，原文件未修改。${preparationMessage(output, stderr.trim() || error.message)}`))
          else resolve(output)
        })
    })
    const value: unknown = JSON.parse(stdout.trim().split(/\r?\n/u).at(-1) ?? '')
    if (!value || typeof value !== 'object' || !('status' in value) || value.status !== 'ready'
      || !('root' in value) || typeof value.root !== 'string' || path.dirname(value.root) !== this.root
      || !('executable' in value) || value.executable !== path.join(value.root, 'program', 'COConvert.exe')
      || !('version' in value) || typeof value.version !== 'string'
      || !('lockSha256' in value) || typeof value.lockSha256 !== 'string') throw new Error('文档渲染组件返回了无效路径或身份。')
    const expected = await sha256(path.join(this.preparationScripts, 'collabora-lock.json'))
    if (value.lockSha256 !== expected) throw new Error('文档渲染组件版本未通过校验。')
    const ready: DocumentRendererReady = { status: 'ready', root: value.root, executable: value.executable, version: value.version, fingerprint: expected }
    const temporary = path.join(this.root, `${randomUUID()}.renderer.json`)
    await fs.writeFile(temporary, JSON.stringify(ready))
    await fs.rename(temporary, path.join(this.root, 'collabora-renderer.json'))
    return ready
  }

  private async run(probe: boolean): Promise<Record<string, unknown>> {
    const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.preparationScripts, 'prepare-runtime.ps1'),
        '-RuntimeDirectory', this.root, '-DownloadDirectory', path.join(this.root, 'downloads'), ...(probe ? ['-ProbeOnly'] : [])],
      { windowsHide: true, encoding: 'utf8' }, (error, output, stderr) => {
        if (error) reject(new Error(`文档运行环境准备失败，原文件未修改。${preparationMessage(output, stderr.trim() || error.message)}`))
        else resolve(output)
      })
    })
    const value: unknown = JSON.parse(stdout.trim().split(/\r?\n/u).at(-1) ?? '')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('文档运行环境返回了无效结果。')
    return value as Record<string, unknown>
  }

  private readyResult(value: Record<string, unknown>): DocumentRuntimeReady {
    if (value.status !== 'ready' || typeof value.root !== 'string' || path.dirname(value.root) !== this.root
      || typeof value.python !== 'string' || value.python !== path.join(value.root, 'python.exe')
      || typeof value.pythonVersion !== 'string' || typeof value.reused !== 'boolean') throw new Error('文档运行环境路径或状态未通过校验。')
    return { status: 'ready', python: value.python, root: value.root, helpersDirectory: this.preparationScripts, pythonVersion: value.pythonVersion, reused: value.reused }
  }

  private async reuseDownloads(workspacePath: string) {
    const source = path.join(workspacePath, '.hbs-office-runtime', 'downloads'), cache = path.join(this.root, 'downloads')
    const lock: unknown = JSON.parse(await fs.readFile(path.join(this.preparationScripts, 'runtime-lock.json'), 'utf8'))
    if (!lock || typeof lock !== 'object' || !('architectures' in lock) || !lock.architectures || typeof lock.architectures !== 'object') throw new Error('文档依赖锁文件无效。')
    const architecture = process.env.PROCESSOR_ARCHITECTURE === 'ARM64' || process.env.PROCESSOR_ARCHITEW6432 === 'ARM64' ? 'arm64' : 'x64'
    const distribution: unknown = (lock.architectures as Record<string, unknown>)[architecture]
    if (!distribution || typeof distribution !== 'object' || !('python' in distribution) || !('wheels' in distribution) || !Array.isArray(distribution.wheels)
      || !('assets' in lock) || !Array.isArray(lock.assets)) throw new Error('文档依赖锁文件缺少当前架构。')
    await fs.mkdir(cache, { recursive: true })
    for (const artifact of [distribution.python, ...distribution.wheels, ...lock.assets]) {
      if (!artifact || typeof artifact !== 'object' || !('filename' in artifact) || typeof artifact.filename !== 'string' || path.basename(artifact.filename) !== artifact.filename
        || !('sha256' in artifact) || typeof artifact.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(artifact.sha256)) throw new Error('文档依赖锁文件条目无效。')
      const destination = path.join(cache, artifact.filename)
      try { await fs.access(destination); continue } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const temporary = path.join(cache, `${randomUUID()}.reuse`)
      try {
        // Hash the Host-owned copy, not a workspace path that could change after checking.
        await fs.copyFile(path.join(source, artifact.filename), temporary)
        if (await sha256(temporary) === artifact.sha256) await fs.rename(temporary, destination)
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(String((error as NodeJS.ErrnoException).code))) throw error
      } finally { await fs.unlink(temporary).catch(() => undefined) }
    }
  }

  async ensure(workspacePath?: string): Promise<DocumentRuntimeReady> {
    const initial = await this.run(true)
    if (initial.status === 'ready') return this.readyResult(initial)
    if (initial.status !== 'missing') throw new Error('文档运行环境状态无法确认，已有文件已保留。')
    if (workspacePath) await this.reuseDownloads(workspacePath)
    return this.readyResult(await this.run(false))
  }
}
