// SPDX-License-Identifier: MPL-2.0
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { commandPlatform } from '../../host/platform-composition'
import {
  createHbsNativeWindowsSandboxBackendCapability,
  createUnavailableRestrictedSandboxBackendCapability,
  type CommandSandboxBackendCapability,
} from '../../sandbox/command-sandbox-policy'
import type { HbsAuthorizedCommandPlan } from '../permissions/authorized-command-plan'
import { revalidateHbsTurnPermissionStateFilesystem, type HbsTurnPermissionState } from '../permissions/turn-permission-state'
import { resolveHbsCommandPathWithinContext } from './command-path-resolution'
import { linuxCommandSandboxBackend } from './linux-command-sandbox'
import type { ProviderNeutralCommandExecutionResult, ProviderNeutralCommandLauncherFactory } from './provider-neutral-command-service'
import { createProviderNeutralPosixCommandLauncherFactory } from './provider-neutral-linux-command-launcher'
import { createProviderNeutralWindowsCommandLauncherFactory } from './provider-neutral-windows-command-launcher'
import type { RuntimeCommandSandboxPolicyRootAuthority } from './runtime-command-broker-client-contract'
import { resolveRuntimeCommandInvocationAsync, resolveRuntimeCommandWorkingDirectory } from './runtime-command-invocation-resolver'
import { ensureWindowsCommandSandboxReady, getWindowsCommandSandboxSetupService } from './windows-command-sandbox-setup-service'

interface CommandBackend {
  readonly tty: 'conpty' | 'posix-pty'
  restricted(state: Pick<HbsTurnPermissionState, 'sandboxImplementation'>): Readonly<CommandSandboxBackendCapability>
  createLauncher(
    context: Readonly<ToolExecutionContext>,
    plan: Readonly<HbsAuthorizedCommandPlan>,
    authorities: readonly RuntimeCommandSandboxPolicyRootAuthority[] | undefined,
  ): ProviderNeutralCommandLauncherFactory
  recordSetupFailure?(state: Readonly<HbsTurnPermissionState>, result: ProviderNeutralCommandExecutionResult): void
}

function launchOptions(context: Readonly<ToolExecutionContext>, plan: Readonly<HbsAuthorizedCommandPlan>) {
  const { permissionState } = plan
  return {
    executionContext: Object.freeze({ ...context }),
    authorizedCanonicalWorkdir: plan.canonicalWorkdir,
    shellEnvironmentPolicy: permissionState.shellEnvironmentPolicy,
    activePermissionProfileId: plan.effectiveProfileId,
    ...(plan.authorizationExpiresAt === undefined ? {} : { authorizationExpiresAt: plan.authorizationExpiresAt }),
    ...(plan.authorizationExpiresAtUptimeMs === undefined ? {} : {
      authorizationExpiresAtUptimeMs: plan.authorizationExpiresAtUptimeMs,
    }),
    revalidateTurnFilesystem: () => revalidateHbsTurnPermissionStateFilesystem(permissionState),
  }
}

/** Binds native adapters only. Authorization, one-shot consumption and the
 * explicit full-access path remain with the executor on every platform. */
export function bindCommandBackend(platform: typeof commandPlatform): CommandBackend | undefined {
  if (platform.launcher === 'none') return undefined
  if (platform.launcher === 'posix') {
    return {
      tty: platform.tty,
      restricted: platform.restricted === 'bubblewrap'
        ? linuxCommandSandboxBackend
        : () => createUnavailableRestrictedSandboxBackendCapability(),
      createLauncher(context, plan, authorities) {
        const { workspaceRoots, temporaryWriteRoots } = plan.permissionState
        return createProviderNeutralPosixCommandLauncherFactory({
          ...launchOptions(context, plan), workspaceRoots, temporaryWriteRoots, authorities: authorities ?? [],
        })
      },
    }
  }
  return {
    tty: platform.tty,
    restricted: state => createHbsNativeWindowsSandboxBackendCapability({ implementation: state.sandboxImplementation }),
    createLauncher(context, plan, authorities) {
      const { permissionState } = plan
      const resolveCwd = (ctx: ToolExecutionContext, value: string, access: 'read' | 'write') =>
        resolveHbsCommandPathWithinContext(ctx, value, access)
      return createProviderNeutralWindowsCommandLauncherFactory({
        ...launchOptions(context, plan),
        windowsSandboxImplementation: permissionState.sandboxImplementation,
        sandboxPrivateDesktop: permissionState.sandboxPrivateDesktop,
        permissionState,
        environmentId: permissionState.environmentId,
        ensureSandboxReady: ensureWindowsCommandSandboxReady,
        ...(authorities ? { sandboxPolicyRootAuthorities: authorities } : {}),
        resolveInvocation: input => resolveRuntimeCommandInvocationAsync({
          ...input, dependencies: { ...input.dependencies, resolveCwd },
        }),
        resolveWorkingDirectory: input => resolveRuntimeCommandWorkingDirectory({
          ...input, dependencies: { ...input.dependencies, resolveCwd },
        }),
      })
    },
    recordSetupFailure(state, result) {
      if (result.targetProcessSpawnState !== 'not_started' || !result.setupIssueCodes?.length) return
      getWindowsCommandSandboxSetupService().recordFailure({
        implementation: state.sandboxImplementation, privateDesktop: state.sandboxPrivateDesktop,
      }, {
        setupIssueCodes: result.setupIssueCodes,
        ...(result.windowsErrorCode ? { windowsErrorCode: result.windowsErrorCode } : {}),
      })
    },
  }
}

export const commandBackend = bindCommandBackend(commandPlatform)
