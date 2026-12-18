// SPDX-License-Identifier: MPL-2.0
/** Portable observation, never a launch grant. Execution still revalidates the Host binding and approval. */
export interface McpAvailability {
  state: 'disabled' | 'missing_dependency' | 'needs_auth' | 'not_mounted' | 'check_required' | 'executable' | 'unsupported' | 'blocked' | 'failed'
  dependencies: 'ready' | 'missing' | 'unknown'
  selection: 'selected' | 'not_selected' | 'unknown'
  admission: 'admitted' | 'not_admitted' | 'unknown'
  toolNames: string[]
  reasonCodes: string[]
  /** Discovery is an observation; it does not admit new tools into an in-flight turn. */
  checkedAt?: string
}

export interface McpTrustedRuntimeProjection {
  runtimeId: string
  kind: 'node-runtime' | 'native-executable'
  displayName: string
  version: string
  source:
    | 'host-electron-node-packaged'
    | 'host-electron-node-development'
    | 'packaged-manifest'
    | 'main-config'
  status: 'configured'
}
