// SPDX-License-Identifier: MPL-2.0
import type { WorkspaceFileContent, WorkspaceFileOperationContext } from '@shared/workspace/workspaceFiles'
import { useWorkbenchStore } from '@/store'
import { resolveSessionBoundWorkspace } from '@/features/workspace/workspaceDisplayNames'
import { buildWorkspaceFileOperationContext } from '@/lib/workspaceFileOperationContext'

export const WORKSPACE_GUIDE_PATH = 'AGENTS.md'
const START = '<!-- hbs:workspace-guide:v1:start -->'
const END = '<!-- hbs:workspace-guide:v1:end -->'
type GuideApi = Pick<Window['workbench'], 'listWorkspaceDirectoryPage' | 'readWorkspaceFile' | 'createWorkspaceFile' | 'writeWorkspaceFile'>
export interface PreparedWorkspaceGuide {
  sessionId: string | null
  workspacePath: string
  workspaceName: string
  context: WorkspaceFileOperationContext
  before: WorkspaceFileContent | null
  content: string
  diff: string
  notes: string[]
}

const code = (text: string) => {
  const clean = text.replace(/[\r\n]+/gu, ' ')
  const fence = '`'.repeat(Math.max(0, ...[...clean.matchAll(/`+/gu)].map((match) => match[0].length)) + 1)
  return `${fence} ${clean} ${fence}`
}
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

function updateManagedGuide(before: string | null, section: string): string {
  if (before === null) return `# 工作区指南\n\n${section}\n`
  const eol = before.includes('\r\n') ? '\r\n' : '\n'
  const generated = section.replace(/\n/gu, eol)
  const starts = [...before.matchAll(/^<!-- hbs:workspace-guide:v1:start -->(?=\r?$)/gmu)]
  const ends = [...before.matchAll(/^<!-- hbs:workspace-guide:v1:end -->(?=\r?$)/gmu)]
  if (starts.length || ends.length) {
    const start = starts[0]?.index ?? -1, end = ends[0]?.index ?? -1
    if (starts.length !== 1 || ends.length !== 1 || end < start) throw new Error('AGENTS.md 的生成区域标记不完整，请先在文件面板检查原文。')
    return before.slice(0, start) + generated + before.slice(end + END.length)
  }
  return before + (before.endsWith(eol + eol) ? '' : before.endsWith(eol) ? eol : eol + eol) + generated + eol
}

/** A single contiguous replacement diff; initializer changes only its own managed section. */
function guideDiff(before: string | null, after: string): string {
  const lines = (value: string) => { if (!value) return []; const result = value.split(/\r\n|\n|\r/u); if (result.at(-1) === '') result.pop(); return result }
  const oldLines = lines(before ?? '')
  const newLines = lines(after)
  let first = 0
  while (first < oldLines.length && first < newLines.length && oldLines[first] === newLines[first]) first += 1
  let oldEnd = oldLines.length, newEnd = newLines.length
  while (oldEnd > first && newEnd > first && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd -= 1; newEnd -= 1 }
  if (first === oldLines.length && first === newLines.length) return '没有需要写入的变更。'
  const from = Math.max(0, first - 3), tail = Math.min(3, oldLines.length - oldEnd)
  return [
    `--- ${before === null ? '/dev/null' : `a/${WORKSPACE_GUIDE_PATH}`}`, `+++ b/${WORKSPACE_GUIDE_PATH}`,
    `@@ -${oldLines.length ? from + 1 : 0},${oldEnd - from + tail} +${newLines.length ? from + 1 : 0},${newEnd - from + tail} @@`,
    ...oldLines.slice(from, first).map((line) => ` ${line}`), ...oldLines.slice(first, oldEnd).map((line) => `-${line}`),
    ...newLines.slice(first, newEnd).map((line) => `+${line}`), ...oldLines.slice(oldEnd, oldEnd + tail).map((line) => ` ${line}`),
  ].join('\n')
}

/** Reads only through the existing Host workspace authority and captures its exact destination. */
export async function prepareWorkspaceGuide(sessionId: string | null, api: GuideApi = window.workbench): Promise<PreparedWorkspaceGuide> {
  const state = useWorkbenchStore.getState()
  const session = sessionId ? state.sessions.find((item) => item.id === sessionId) : undefined
  if (sessionId && !session) throw new Error('会话信息尚未读取，请稍后重试。')
  const useWorktree = session?.metadata?.preferredUseWorktree ?? state.useWorktree
  const environment = session?.metadata?.preferredExecEnvironment ?? state.execEnvironment
  const workspace = session ? resolveSessionBoundWorkspace(session, state.workspaces, useWorktree && environment === 'local' ? state.sessionWorktrees : {}) : state.currentWorkspace
  if (!workspace?.path) throw new Error('请先选择工作区，再创建 AGENTS.md。')
  const workspacePath = workspace.path
  const context = buildWorkspaceFileOperationContext({ session, sessionId, workspace, workspaceRoot: workspacePath, source: 'chat', actor: 'user' })
  if (!context) throw new Error('工作区文件上下文尚未就绪。')
  const nodes: Awaited<ReturnType<GuideApi['listWorkspaceDirectoryPage']>>['nodes'] = []
  let cursor: string | null | undefined
  do { const page = await api.listWorkspaceDirectoryPage(workspacePath, '', cursor, context); nodes.push(...page.nodes); cursor = page.nextCursor } while (cursor !== null)
  const guide = nodes.find((node) => node.name === WORKSPACE_GUIDE_PATH)
  if (guide?.isFolder) throw new Error('工作区已存在同名目录 AGENTS.md，不能覆盖。')
  const packageNode = nodes.find((node) => !node.isFolder && node.name === 'package.json')
  const [beforeRead, packageRead] = await Promise.allSettled([
    guide ? api.readWorkspaceFile(workspacePath, WORKSPACE_GUIDE_PATH, context) : Promise.resolve(null),
    packageNode ? api.readWorkspaceFile(workspacePath, packageNode.path, context) : Promise.resolve(null),
  ])
  if (beforeRead.status === 'rejected') throw beforeRead.reason
  const before = beforeRead.value
  if (before && (!before.isText || before.kind !== 'text' || before.readMode === 'metadata' || !Number.isFinite(before.lastModifiedAt))) throw new Error('现有 AGENTS.md 无法完整读取或缺少文件版本，原文件已保留。')
  const notes: string[] = []
  let manifest: Record<string, unknown> | null = null
  if (packageRead.status === 'rejected') notes.push('未能读取 package.json，候选中没有推测它的脚本。')
  else if (packageRead.value) {
    if (packageRead.value.readMode === 'metadata' || !packageRead.value.isText) notes.push('package.json 未能完整读取，候选中没有推测它的脚本。')
    else try { manifest = record(JSON.parse(packageRead.value.content)) } catch { notes.push('package.json 不是有效 JSON，候选中没有推测它的脚本。') }
  }
  const names = new Set(nodes.map((node) => node.name))
  const references = ['README.md', 'README', 'CONTRIBUTING.md', 'CLAUDE.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'CMakeLists.txt', 'Makefile', 'justfile'].filter((name) => names.has(name))
  const directories = nodes.filter((node) => node.isFolder)
  const entryDirectories = ['src', 'app', 'apps', 'packages', 'shared', 'electron', 'native', 'lib', 'include', 'tests', 'test', 'scripts', 'docs', 'assets', 'public'].filter((name) => directories.some((node) => node.name === name))
  const scriptRecord = record(manifest?.scripts)
  const scripts = scriptRecord ? Object.keys(scriptRecord).filter((name) => typeof scriptRecord[name] === 'string') : []
  const commonScripts = scripts.filter((name) => /^(?:dev|start|build|test|lint|typecheck|check|verify)(?::|$)/u.test(name))
  const packageManager = typeof manifest?.packageManager === 'string' ? manifest.packageManager : names.has('pnpm-lock.yaml') ? 'pnpm（pnpm-lock.yaml）' : names.has('yarn.lock') ? 'Yarn（yarn.lock）' : names.has('bun.lock') || names.has('bun.lockb') ? 'Bun' : names.has('package-lock.json') ? 'npm（package-lock.json）' : undefined
  const lines = [START, '## 工作区概览', '', `工作区：${code(workspace.name || workspacePath.split(/[\\/]/u).filter(Boolean).at(-1) || workspacePath)}。`,
    ...(typeof manifest?.name === 'string' ? [`项目清单名称：${code(manifest.name)}。`] : []),
    ...(typeof manifest?.description === 'string' && manifest.description.trim() ? [`项目描述（来自 package.json）：${code(manifest.description)}。`] : []),
    '', '### 资料与目录入口', '',
    ...(references.length ? references.map((name) => `- ${code(name)}`) : ['- 根目录尚未发现常见说明文件或工程清单；职责与运行入口需要从源码核对。']),
    ...(entryDirectories.length ? ['', `常见目录入口：${entryDirectories.map(code).join('、')}。`] : []),
    `根目录已发现 ${directories.length} 个目录、${nodes.length - directories.length - (guide ? 1 : 0)} 个其他文件（不含本文件）。完整目录从工作区文件面板读取；这里保留入口索引。`,
    ...(packageNode ? ['', '### package.json 脚本', '', ...(packageManager ? [`包管理器线索：${code(packageManager)}。`] : []),
      ...(commonScripts.length ? [`常见开发与检查脚本：${commonScripts.map(code).join('、')}。`] : []),
      scripts.length ? `清单共有 ${scripts.length} 个脚本。执行前读取 package.json 中的实际命令与适用条件。` : '未读取到可用脚本；运行方式以项目说明和工程清单为准。'] : []),
    '', '### 开始工作', '',
    '- 先阅读上面的现有项目说明和适用目录中的指令。',
    '- 根据当前任务定位实际源码、相关测试与数据文件，再决定修改范围。',
    '- 把运行过的命令与结果记录在会话中；未验证的行为保持明确。',
    '', '本节由工作区根目录和项目清单生成。更新本节会保留此标记区域以外的内容。', END,
  ]
  const content = updateManagedGuide(before?.content ?? null, lines.join('\n'))
  return { sessionId, workspacePath, workspaceName: workspace.name, context, before, content, diff: guideDiff(before?.content ?? null, content), notes }
}

/** Uses the existing no-clobber create and version-checked save owners. */
export async function commitWorkspaceGuide(prepared: PreparedWorkspaceGuide, api: GuideApi = window.workbench): Promise<void> {
  if (prepared.before === null) { await api.createWorkspaceFile(prepared.workspacePath, WORKSPACE_GUIDE_PATH, prepared.content, prepared.context, 'error'); return }
  const current = await api.readWorkspaceFile(prepared.workspacePath, WORKSPACE_GUIDE_PATH, prepared.context)
  if (current.content !== prepared.before.content || current.lastModifiedAt !== prepared.before.lastModifiedAt) throw new Error('AGENTS.md 已在磁盘变化，请重新生成预览后再应用；当前文件已保留。')
  if (prepared.content === prepared.before.content) return
  await api.writeWorkspaceFile(prepared.workspacePath, WORKSPACE_GUIDE_PATH, prepared.content, prepared.before.lastModifiedAt, prepared.context)
}
