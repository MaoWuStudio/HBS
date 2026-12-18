// SPDX-License-Identifier: MPL-2.0
import type { ExtensionResult } from './extensionContracts'

export const BUILTIN_MODULE_IDS = ['browser', 'diff', 'terminal'] as const
export type BuiltinModuleId = typeof BUILTIN_MODULE_IDS[number]
export const BUILTIN_MODULE_CHANNELS = {
  read: 'builtin-modules:read',
  setEnabled: 'builtin-modules:set-enabled',
  changed: 'builtin-modules:changed',
} as const
export interface BuiltinModulesSnapshot {
  readonly modules: Readonly<Record<BuiltinModuleId, boolean>>
}
export const DEFAULT_BUILTIN_MODULES: BuiltinModulesSnapshot = Object.freeze({
  modules: Object.freeze({ browser: true, diff: true, terminal: true }),
})
export function isBuiltinModuleId(value: unknown): value is BuiltinModuleId {
  return value === 'browser' || value === 'diff' || value === 'terminal'
}
export interface BuiltinModulesApi {
  builtinModulesRead(): Promise<ExtensionResult<BuiltinModulesSnapshot>>
  builtinModulesSetEnabled(input: Readonly<{ moduleId: BuiltinModuleId; enabled: boolean }>): Promise<ExtensionResult<BuiltinModulesSnapshot>>
  onBuiltinModulesChanged(listener: (snapshot: BuiltinModulesSnapshot) => void): () => void
}
