// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLocaleGuardHost,
  RuntimeLocaleGuardSnapshot,
  RuntimeOutputDecoder,
  RuntimeProcessLocaleGuardInput,
  RuntimeProcessLocaleGuardResult,
} from '@shared/runtime/runtimeLocaleGuard'

type WorkspaceRuntimeLocaleGuardPort = Pick<
  RuntimeLocaleGuardHost,
  'createRuntimeProcessLocaleGuard' | 'createRuntimeOutputDecoder'
>

let installedWorkspaceRuntimeLocaleGuardPort: WorkspaceRuntimeLocaleGuardPort | undefined

export function installWorkspaceRuntimeLocaleGuardPort(port: WorkspaceRuntimeLocaleGuardPort): void {
  installedWorkspaceRuntimeLocaleGuardPort = port
}

function requireWorkspaceRuntimeLocaleGuardPort(): WorkspaceRuntimeLocaleGuardPort {
  if (!installedWorkspaceRuntimeLocaleGuardPort) {
    throw new Error('workspace_runtime_locale_guard_port_not_installed')
  }
  return installedWorkspaceRuntimeLocaleGuardPort
}

export function createRuntimeProcessLocaleGuard(
  input: RuntimeProcessLocaleGuardInput = {},
): RuntimeProcessLocaleGuardResult {
  return requireWorkspaceRuntimeLocaleGuardPort().createRuntimeProcessLocaleGuard(input)
}

export function createRuntimeOutputDecoder(
  guard: RuntimeLocaleGuardSnapshot,
  options: { primaryEncoding?: string } = {},
): RuntimeOutputDecoder {
  return requireWorkspaceRuntimeLocaleGuardPort().createRuntimeOutputDecoder(guard, options)
}
