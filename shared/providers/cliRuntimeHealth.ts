// SPDX-License-Identifier: MPL-2.0
export type CliRuntimeHealth =
  | 'not_installed'
  | 'auth_missing'
  | 'config_invalid'
  | 'protocol_incompatible'
  | 'runtime_unavailable'
  | 'ready'
