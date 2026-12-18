// SPDX-License-Identifier: MPL-2.0
import { workspacePlatform } from '../host/platform-composition'
import path from 'node:path'
import type { TerminalSourceDirectory } from '@shared/terminal/terminalWorkbench'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'
import { loadConfig } from '../config/config-store'
import { getSessionMetadata } from '../persistence/database/app-database'
import { resolveMainHbsSessionWorkspaceBinding } from '../tools/permissions/session-workspace-root-selection'
import { parseWorkspaceCollectionsSnapshot } from '@shared/workspace/workspaceCollections'

/** Directory choices are projections of the current Main-owned binding, not
 * executable paths supplied by a plugin or a change to the chat's workspace. */
export function terminalSourceDirectories(scope: ExtensionWorkbenchScope, workspace: string, workspaceCollectionId?: string | null): TerminalSourceDirectory[] {
  const current = { id: 'current', name: path.basename(workspace) || workspace, path: workspace }
  if (scope.resourceScope !== 'workbench') return [current]
  const config = loadConfig()
  const metadata = scope.sessionId ? getSessionMetadata(scope.sessionId) : undefined
  const binding = scope.sessionId ? resolveMainHbsSessionWorkspaceBinding({
    sessionId: scope.sessionId,
    workspaceCollectionId: metadata?.preferredWorkspaceCollectionId,
    workspaceCollections: config.workspaceCollections,
    legacyRootSelectorToken: scope.workspaceId ?? undefined,
    legacyPathSelectors: [scope.workspacePath],
    registeredWorkspaces: config.workspaces ?? [],
  }) : undefined
  let directories = binding?.roots.map(root => ({ id: root.workspaceId, name: path.basename(root.canonicalPath) || root.canonicalPath, path: root.canonicalPath })) ?? []
  if (!scope.sessionId) {
    const collections = parseWorkspaceCollectionsSnapshot(config.workspaceCollections).collections.filter(collection => scope.workspaceId && collection.workspaceIds.includes(scope.workspaceId) && (!workspaceCollectionId || collection.id === workspaceCollectionId))
    if (workspaceCollectionId && collections.length !== 1) throw new Error('terminal_source_collection_not_bound')
    if (collections.length === 1) directories = collections[0].workspaceIds.flatMap(id => {
      const roots = config.workspaces?.filter(root => root.id === id) ?? []
      return roots.length === 1 ? [{ id, name: roots[0].name || path.basename(roots[0].path), path: roots[0].path }] : []
    })
  }
  const currentKey = workspacePlatform.absoluteKey(workspace)
  return directories.some(root => workspacePlatform.absoluteKey(root.path) === currentKey) ? directories : [current, ...directories]
}
