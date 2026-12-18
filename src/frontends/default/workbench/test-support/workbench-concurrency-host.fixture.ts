// SPDX-License-Identifier: MPL-2.0
import type { AgentTask, AgentTaskRequest } from '@shared/agents/agentTasks'
import type { InstalledExtension } from '@shared/extensions/extensionContracts'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { useWorkbenchStore } from '@/store'
import { benchmarkClient, installBenchmarkHost } from '../../chat/test-support/chat-ui-benchmark-host.fixture'

const noop = () => undefined
const subscribe = () => noop
export const hostCounts: Record<string, number> = {}
export const fixtureWorkspace = { id: 'fixture-workspace', path: 'F:\\hbs-synthetic-workspace', name: '合成工作区', branch: 'fixture' }
export const fixtureHistory = new Map<string, ChatMessage[]>()
export let fixtureTasks: AgentTask[] = []
const taskListeners = new Set<(value: { sessionId: string; taskId: string; revision: number }) => void>()
const documents = new Set<string>()
const extension: InstalledExtension = {
  id: 'concurrency-fixture', packageId: 'test.concurrency', name: '合成预览', version: '1.0.0', enabled: true, installedAt: '2026-10-25T00:00:00Z', source: 'local', settings: {},
  bundledCapabilities: { skills: false, mcp: false },
  contributes: { apps: [{ id: 'preview', title: '合成预览', entry: 'preview.html', capabilities: { uiEnvironmentV1: 'read' } }], actions: [], settings: [], themes: [] },
}
function count<A extends unknown[], R>(name: string, action: (...args: A) => R) {
  return (...args: A): R => { hostCounts[name] = (hostCounts[name] ?? 0) + 1; return action(...args) }
}
const readable = <T,>(getSnapshot: () => T) => ({ getSnapshot, subscribe })
const sessionSnapshot = { activeSessionId: 'main-0', items: [] }
const workspacesSnapshot = { activeWorkspaceId: fixtureWorkspace.id, items: [fixtureWorkspace] }
export const concurrencyClient = Object.assign(benchmarkClient, {
  sessions: readable(() => sessionSnapshot), workspaces: readable(() => workspacesSnapshot),
  connection: readable(() => ({ status: 'connected' })), appWindow: readable(() => ({ isMaximized: false, controlsAvailable: false })),
})
export function resetHostCounts() { for (const key of Object.keys(hostCounts)) delete hostCounts[key] }
export function hostSnapshot() { return { calls: { ...hostCounts }, liveExtensionDocuments: documents.size, taskSubscribers: taskListeners.size } }
export function setFixtureTasks(tasks: AgentTask[]) { fixtureTasks = tasks }
export function publishTaskChanges() {
  fixtureTasks = fixtureTasks.map(task => ({ ...task, revision: task.revision + 1, updatedAt: Date.now() }))
  for (const task of fixtureTasks) for (const listener of taskListeners) listener({ sessionId: task.rootSessionId, taskId: task.id, revision: task.revision })
}
export function installConcurrencyHost() {
  installBenchmarkHost()
  Object.assign(window.workbench, {
    extensionsList: count('extensionsList', async () => ({ ok: true, value: { extensions: [extension], retained: [] } })),
    onExtensionsChanged: subscribe, onExtensionsNotice: subscribe,
    extensionsReadAppDocument: count('extensionsReadAppDocument', async (input: { extensionId: string; appId: string; instanceId?: string }) => {
      // Real sandboxed iframe lifecycle, deterministic synthetic content. No native
      // browser engine, editor or third-party plugin is represented by this page.
      const html = `<!doctype html><meta charset="utf-8"><style>body{font:14px sans-serif;padding:20px}p{line-height:1.8}</style><h2>${input.instanceId}</h2><textarea aria-label="fixture document draft">保留的标签页草稿</textarea>${'<p>本地合成预览：只测工作面生命周期与并发响应。</p>'.repeat(30)}<script>addEventListener('message',event=>{if(event.data?.channel==='hbs:ui-environment')parent.postMessage({fixtureEnvironmentReceived:true},'*')})</script>`
      const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
      documents.add(url)
      return { ok: true, value: { extensionId: input.extensionId, appId: input.appId, title: input.instanceId ?? '预览', url, srcDoc: html, capabilities: { uiEnvironmentV1: 'read' } } }
    }),
    extensionsCloseAppDocument: count('extensionsCloseAppDocument', async (input: { documentUrl: string }) => { documents.delete(input.documentUrl) }),
    agentTask: count('agentTask', async (input: AgentTaskRequest) => {
      const snapshot = { sessionId: input.sessionId, tasks: fixtureTasks }
      if (input.type === 'list') return { ok: true, snapshot }
      if (input.type === 'detail') {
        const task = fixtureTasks.find(task => task.id === input.taskId)!
        const all = fixtureHistory.get(task.childSessionId) ?? []
        const end = input.beforeMessageId ? all.findIndex(message => message.id === input.beforeMessageId) : all.length
        const messages = all.slice(Math.max(0, end - 64), end)
        return { ok: true, snapshot, detail: { task, messages, hasMore: end > 64, beforeMessageId: messages[0]?.id } }
      }
      return { ok: false, error: 'fixture_control_not_exercised' }
    }),
    onAgentTaskChanged: (listener: (value: { sessionId: string; taskId: string; revision: number }) => void) => { taskListeners.add(listener); return () => taskListeners.delete(listener) },
    loadMessagePage: count('loadMessagePage', async (options: { sessionId: string; beforeMessageId?: string; limit?: number }) => {
      const all = fixtureHistory.get(options.sessionId) ?? []
      const end = options.beforeMessageId ? all.findIndex(message => message.id === options.beforeMessageId) : all.length
      const messages = all.slice(Math.max(0, end - (options.limit ?? 64)), end)
      return { messages, hasMore: end > messages.length, oldestMessageId: messages[0]?.id ?? null, historyRevision: 1 }
    }),
    getSession: count('getSession', async (sessionId: string) => useWorkbenchStore.getState().sessions.find(session => session.id === sessionId)),
    getSessions: async () => useWorkbenchStore.getState().sessions,
    listWorkspaceDirectory: count('listWorkspaceDirectory', async () => Array.from({ length: 15 }, (_, index) => ({ name: `fixture-${index}.md`, path: `fixture-${index}.md`, type: 'file' }))),
    readWorkspaceFile: count('readWorkspaceFile', async (_workspace: string, relativePath: string) => ({ path: relativePath, name: relativePath, kind: 'markdown', isText: true, readMode: 'full', editable: true, encoding: 'utf8', content: `# ${relativePath}\n\n${'这是用于真实文件预览组件的合成 Markdown。\n\n'.repeat(60)}`, size: 8000, lastModifiedAt: 1 })),
    getWorkspaceFileDiff: count('getWorkspaceFileDiff', async () => ({ diffText: '', staged: false })),
    getWorkspaceGitStatus: count('getWorkspaceGitStatus', async () => ({ branch: 'fixture', files: [], isGitRepository: false })),
    getWorkspaceGitReview: count('getWorkspaceGitReview', async () => ({ files: [], branch: 'fixture', isGitRepository: false })),
    listWorkspaceFileAnnotations: count('listWorkspaceFileAnnotations', async () => ({ annotations: [] })),
    updateSession: async () => undefined,
    getPlans: async () => [],
  })
}
