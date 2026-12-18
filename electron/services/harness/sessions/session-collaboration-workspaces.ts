// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { normalizeFilesystemPathForComparison as normalize } from '../../sandbox/filesystem/filesystem-path-normalization'
import { WorkspaceRegistryService } from '../../workspace/registry/workspace-registry-service'
import { ensureDefaultLocalSpace } from '../../workspace/local-space/local-space'
import { loadConfig } from '../../config/config-store'

const registry = new WorkspaceRegistryService({ normalizeFilesystemPathForComparison: normalize })
export async function secretaryRepositoryHint(workspace:string) {
  const match = registry.loadWorkspaces().find(row => normalize(row.path) === normalize(workspace))
  if (!match) return
  const {repoName} = await registry.detectGitInfo(match.path)
  return repoName && /^[\w.-]+\/[\w.-]+$/u.test(repoName) ? repoName : undefined
}

export function defaultConversationWorkspace() {
  const workspace = registry.ensureDefaultLocalWorkspace({force:true})
  if (!workspace) throw new Error('默认本地工作区不可用。')
  return workspace
}
export async function registerCollaborationWorkspace(path: string, builtin: boolean) {
  const registered = registry.loadWorkspaces().find(item => normalize(item.path) === normalize(path))
  if (registered) return registered
  if (builtin) return defaultConversationWorkspace()
  const entry = await registry.registerDroppedWorkspace(path)
  if (!entry) throw new Error('工作目录已不可用。')
  return entry
}
export function collaborationWorkspaces(rolePath?: string | null, chiefPath?: string | null) {
  const builtin = registry.getDefaultLocalSpaceInfo().workspace
  const entries = registry.loadWorkspaces().map(({id,name,path}) => ({id,name,path}))
  if (!entries.some(entry => normalize(entry.path) === normalize(builtin.path))) entries.push(builtin)
  const workspaces = entries.map(entry => ({id:entry.id, name:entry.name, path:entry.path, isBuiltinDefault:normalize(entry.path) === normalize(builtin.path)}))
  for (const candidate of [rolePath, chiefPath]) {
    if (!candidate?.trim() || !path.isAbsolute(candidate)) continue
    const registered = workspaces.find(entry => normalize(entry.path) === normalize(candidate))
    if (registered?.isBuiltinDefault) break
    if (registered) return {workspaces, resolvedDefaultWorkspacePath:registered.path}
    try {
      if (fs.statSync(candidate).isDirectory()) return {workspaces, resolvedDefaultWorkspacePath:path.resolve(candidate)}
    } catch { /* A moved or inaccessible directory falls back to the next preference. */ }
  }
  return {workspaces, resolvedDefaultWorkspacePath:ensureDefaultLocalSpace({config:loadConfig(['localSpace']).localSpace}).workspace.path}
}
