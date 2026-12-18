// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeLocaleGuardHost,
  RuntimeLocaleGuardSnapshot,
  RuntimeOutputDecoder,
  RuntimeProcessLocaleGuardInput,
  RuntimeProcessLocaleGuardResult,
} from '@shared/runtime/runtimeLocaleGuard'

type ProviderRuntimeLocaleGuardPort = Pick<
  RuntimeLocaleGuardHost,
  'createRuntimeProcessLocaleGuard' | 'createRuntimeOutputDecoder'
>

let installedProviderRuntimeLocaleGuardPort: ProviderRuntimeLocaleGuardPort | undefined

export function installProviderRuntimeLocaleGuardPort(port: ProviderRuntimeLocaleGuardPort): void {
  installedProviderRuntimeLocaleGuardPort = port
}

function requireProviderRuntimeLocaleGuardPort(): ProviderRuntimeLocaleGuardPort {
  if (!installedProviderRuntimeLocaleGuardPort) {
    throw new Error('provider_runtime_locale_guard_port_not_installed')
  }
  return installedProviderRuntimeLocaleGuardPort
}

export function createRuntimeProcessLocaleGuard(
  input: RuntimeProcessLocaleGuardInput = {},
): RuntimeProcessLocaleGuardResult {
  return requireProviderRuntimeLocaleGuardPort().createRuntimeProcessLocaleGuard(input)
}

export function createRuntimeOutputDecoder(
  guard: RuntimeLocaleGuardSnapshot,
  options: { primaryEncoding?: string } = {},
): RuntimeOutputDecoder {
  return requireProviderRuntimeLocaleGuardPort().createRuntimeOutputDecoder(guard, options)
}
