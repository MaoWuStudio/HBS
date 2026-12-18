// SPDX-License-Identifier: MPL-2.0
import type { ShellCommandHostTransportProfile } from '@shared/commands/shellCommandContract'
import type { RuntimeCommandShell } from '@shared/commands/runtimeCommandInvocation'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { normalizeHostManagedNativeAgentRunCommandInvocation } from './runtime-command-invocation'
import { resolveRuntimeCommandInvocationAsync } from './runtime-command-invocation-resolver'
import { resolvedRuntimeCommandLocaleShellKind } from './runtime-command-task-policy'
import { resolveHbsCommandPathWithinContext } from './command-path-resolution'

export function projectShellCommandHostTransportProfile(input: {
  shell: RuntimeCommandShell
  executablePath: string
}): ShellCommandHostTransportProfile | undefined {
  const shellKind = resolvedRuntimeCommandLocaleShellKind(input.shell, input.executablePath)
  if (shellKind === 'pwsh' || shellKind === 'powershell') {
    return Object.freeze({ executable: shellKind })
  }
  if (input.shell === 'git-bash') return Object.freeze({ executable: 'bash' })
  return undefined
}

/**
 * Resolves the model-facing shell identity through the same Host planner used
 * for real commands. Failure only falls back to the conservative shared
 * contract; prompt discovery never authorizes or executes a process.
 */
export async function resolveShellCommandHostTransportProfile(
  toolExecutionContext: ToolExecutionContext,
): Promise<ShellCommandHostTransportProfile | undefined> {
  const normalized = normalizeHostManagedNativeAgentRunCommandInvocation({
    command: process.platform === 'win32' ? '$null' : ':',
  })
  if (normalized.status !== 'normalized') return undefined

  try {
    const resolution = await resolveRuntimeCommandInvocationAsync({
      invocation: normalized.invocation,
      toolExecutionContext,
      cwdAccess: 'read',
      dependencies: { resolveCwd: (context, requested, operation) => resolveHbsCommandPathWithinContext(context, requested, operation) },
    })
    if (resolution.status !== 'resolved') return undefined
    return projectShellCommandHostTransportProfile(resolution.plan)
  } catch {
    return undefined
  }
}
