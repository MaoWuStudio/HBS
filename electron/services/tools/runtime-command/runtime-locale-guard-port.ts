// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLocaleGuardHost,
  RuntimeLocaleGuardSnapshot,
  RuntimeOutputDecoder,
  RuntimeOutputDecodingSummary,
  RuntimeProcessLocaleGuardInput,
  RuntimeProcessLocaleGuardResult,
} from '@shared/runtime/runtimeLocaleGuard'

type ToolsRuntimeLocaleGuardPort = Pick<
  RuntimeLocaleGuardHost,
  | 'createRuntimeProcessLocaleGuard'
  | 'createRuntimeOutputDecoder'
  | 'mergeRuntimeOutputDecodingSummaries'
>

let installedToolsRuntimeLocaleGuardPort: ToolsRuntimeLocaleGuardPort | undefined

export function installToolsRuntimeLocaleGuardPort(port: ToolsRuntimeLocaleGuardPort): void {
  installedToolsRuntimeLocaleGuardPort = port
}

function requireToolsRuntimeLocaleGuardPort(): ToolsRuntimeLocaleGuardPort {
  if (!installedToolsRuntimeLocaleGuardPort) {
    throw new Error('tools_runtime_locale_guard_port_not_installed')
  }
  return installedToolsRuntimeLocaleGuardPort
}

export function createRuntimeProcessLocaleGuard(
  input: RuntimeProcessLocaleGuardInput = {},
): RuntimeProcessLocaleGuardResult {
  return requireToolsRuntimeLocaleGuardPort().createRuntimeProcessLocaleGuard(input)
}

export function createRuntimeOutputDecoder(
  guard: RuntimeLocaleGuardSnapshot,
  options: { primaryEncoding?: string } = {},
): RuntimeOutputDecoder {
  return requireToolsRuntimeLocaleGuardPort().createRuntimeOutputDecoder(guard, options)
}

export function mergeRuntimeOutputDecodingSummaries(
  stdout: RuntimeOutputDecodingSummary,
  stderr: RuntimeOutputDecodingSummary,
): RuntimeOutputDecodingSummary {
  return requireToolsRuntimeLocaleGuardPort().mergeRuntimeOutputDecodingSummaries(stdout, stderr)
}
