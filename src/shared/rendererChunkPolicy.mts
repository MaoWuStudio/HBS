// SPDX-License-Identifier: MPL-2.0
const NODE_MODULES_SEGMENT = '/node_modules/'

function packagePathMatches(moduleId: string, packageName: string): boolean {
  return moduleId.includes(`${NODE_MODULES_SEGMENT}${packageName}/`)
}

/**
 * Keep only stable framework/tooling islands explicit. Route code and
 * unclassified packages must remain under Rollup's dynamic-import graph;
 * putting them in a catch-all vendor or directory chunk makes one shared
 * startup import eagerly pull every deferred editor and workspace dependency.
 */
export function rendererManualChunk(rawModuleId: string): string | undefined {
  const moduleId = rawModuleId.replace(/\\/gu, '/')
  if (!moduleId.includes(NODE_MODULES_SEGMENT)) return undefined

  if (
    packagePathMatches(moduleId, 'react')
    || packagePathMatches(moduleId, 'react-dom')
    || packagePathMatches(moduleId, 'scheduler')
  ) return 'vendor-react'

  if (moduleId.includes(`${NODE_MODULES_SEGMENT}react-router`)) return 'vendor-router'
  if (packagePathMatches(moduleId, 'lucide-react')) return 'vendor-icons'
  return undefined
}
