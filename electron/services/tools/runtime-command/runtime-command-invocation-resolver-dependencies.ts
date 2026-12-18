// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'

import type { RuntimeCommandCwdAccess } from '@shared/commands/runtimeCommandResolvedInvocation'
import type {
  ResolvedToolExecutionPath,
  ToolExecutionContext,
} from '@shared/tools/toolExecutionContext'
import { resolvePathWithinToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'

export interface RuntimeCommandInvocationResolverDependencies {
  realpath(value: string): string | undefined
  isRegularFile(value: string): boolean
  isDirectory(value: string): boolean
  readDirectoryNames(value: string): readonly string[]
  resolveCwd(
    context: ToolExecutionContext,
    requestedPath: string,
    access: RuntimeCommandCwdAccess,
  ): ResolvedToolExecutionPath
}

export const DEFAULT_RUNTIME_COMMAND_INVOCATION_RESOLVER_DEPENDENCIES:
  RuntimeCommandInvocationResolverDependencies = {
  realpath(value) {
    try {
      return fs.realpathSync.native(value)
    } catch {
      return undefined
    }
  },
  isRegularFile(value) {
    try {
      return fs.statSync(value).isFile()
    } catch {
      return false
    }
  },
  isDirectory(value) {
    try {
      return fs.statSync(value).isDirectory()
    } catch {
      return false
    }
  },
  readDirectoryNames(value) {
    try {
      return fs.readdirSync(value, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right))
        .slice(0, 32)
    } catch {
      return []
    }
  },
  resolveCwd(context, requestedPath, access) {
    return resolvePathWithinToolExecutionContext(context, requestedPath, access, {
      preserveRequestedPath: true,
      expandHome: false,
    })
  },
}
