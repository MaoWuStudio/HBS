// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { BrowserDevServer, BrowserDevServerStartResult } from '@shared/browser/browserUserActions'
import type { TerminalWorkbenchService } from '../terminal/terminal-workbench-service'

interface DevelopmentService { id: string; name: string; script: string; runner: string; port?: number }
type CreationAuthority = { assertCurrent(): void; signal: AbortSignal }
const workspaceKey = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
function object(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) }
function quote(value: string): string { return `'${value.replace(/'/gu, "''")}'` }
export class BrowserDevelopmentServers {
  private readonly terminalsByService = new Map<string, string>()
  private readonly pending = new Map<string, Promise<BrowserDevServerStartResult>>()
  private readonly terminalWorkspaces = new Map<string, string>()
  constructor(private readonly terminals: () => Pick<TerminalWorkbenchService, 'create' | 'getState'> | undefined) {}
  private definitions(workspacePath: string, packageJson: string): DevelopmentService[] {
    const manifest: unknown = JSON.parse(packageJson)
    if (!object(manifest)) throw new Error('开发服务 package.json 格式无效。')
    const previewServers = object(manifest.hongbaoshu) ? manifest.hongbaoshu.previewServers : undefined
    if (previewServers === undefined || manifest.scripts === undefined) return []
    if (!object(previewServers)) throw new Error('开发服务 hongbaoshu.previewServers 格式无效。')
    const scripts = manifest.scripts
    if (!object(scripts)) throw new Error('开发服务 scripts 格式无效。')
    const configured = typeof manifest.packageManager === 'string' ? manifest.packageManager.split('@')[0] : 'npm'
    const runner = configured === 'pnpm' || configured === 'yarn' || configured === 'bun' ? configured : 'npm'
    const services: DevelopmentService[] = []
    for (const [name, script] of Object.entries(previewServers)) {
      if (!name.trim() || typeof script !== 'string' || !script.trim() || !Object.hasOwn(scripts, script)) continue
      const command = scripts[script]
      if (typeof command !== 'string' || !command.trim()) continue
      const port = command.match(/(?:--port(?:=|\s+)|(?:^|\s)-p\s+)(\d+)(?:\s|$)/u)?.[1]
      const id = createHash('sha256').update(JSON.stringify([workspaceKey(workspacePath), runner, name, script, command])).digest('hex')
      services.push({ id, name, script, runner, ...(port && Number(port) >= 1 && Number(port) <= 65535 ? { port: Number(port) } : {}) })
    }
    return services
  }
  list(workspacePath: string, packageJson: string): BrowserDevServer[] {
    return this.definitions(workspacePath, packageJson).map((service) => {
      const terminalId = this.terminalsByService.get(service.id)
      const terminal = this.terminals()?.getState().sessions.find((session) => session.id === terminalId)
      return { id: service.id, name: service.name, ...(service.port ? { port: service.port } : {}), ...(terminal ? { terminalId, status: terminal.status === 'exited' || terminal.status === 'error' ? 'exited' as const : 'running' as const } : {}) }
    })
  }
  ownsTerminal(workspacePath: string, terminalId: string): boolean { return this.terminalWorkspaces.get(terminalId) === workspaceKey(workspacePath) }
  async start(workspacePath: string, packageJson: string, id: string, authority?: CreationAuthority): Promise<BrowserDevServerStartResult> {
    authority?.assertCurrent()
    const service = this.definitions(workspacePath, packageJson).find((entry) => entry.id === id)
    if (!service) throw new Error('开发服务定义已经变化，请重新打开菜单后选择。')
    const active = this.pending.get(id)
    if (active) { const result = await active; authority?.assertCurrent(); return result }
    const start = this.startSelected(workspacePath, service, authority).finally(() => { this.pending.delete(id) })
    this.pending.set(id, start)
    return start
  }
  private async startSelected(workspacePath: string, { id, name, script, runner }: DevelopmentService, authority?: CreationAuthority): Promise<BrowserDevServerStartResult> {
    authority?.assertCurrent()
    const terminals = this.terminals()
    if (!terminals) throw new Error('终端服务不可用。')
    const currentId = this.terminalsByService.get(id)
    if (currentId && terminals.getState().sessions.some((session) => session.id === currentId && session.status !== 'exited' && session.status !== 'error')) return { terminalId: currentId }
    const previousIds = new Set(terminals.getState().sessions.map((session) => session.id))
    const executable = process.platform === 'win32' && runner !== 'bun' ? `${runner}.cmd` : runner
    const command = `& ${quote(executable)} 'run' '--' ${quote(script)}; exit $LASTEXITCODE`
    const title = `开发服务 · ${name}`
    const state = await terminals.create({ cwd: workspacePath, columns: 100, rows: 30, title, command }, authority)
    authority?.assertCurrent()
    const started = state.sessions.find((session) => !previousIds.has(session.id) && session.title === title && session.cwd.toLowerCase() === workspacePath.toLowerCase())
    if (!started) throw new Error('开发服务终端未创建。')
    this.terminalsByService.set(id, started.id)
    this.terminalWorkspaces.set(started.id, workspaceKey(workspacePath))
    if (started.status === 'error') throw new Error(started.error || '开发服务启动失败。')
    return { terminalId: started.id }
  }
}
