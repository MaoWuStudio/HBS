// SPDX-License-Identifier: MPL-2.0
import type { ExtensionWorkbenchCapability, ExtensionWorkbenchContext } from '@shared/extensions/extensionContracts'

/** Main-issued app scope. Domain owners validate their own request DTOs and resources. */
export interface ExtensionWorkbenchScope extends ExtensionWorkbenchContext {
  readonly openFileLease?: import('./extension-file-leases').ExtensionFileLeases['open']
  readonly bundledSecretary?: boolean
  readonly installationId: string
  readonly access: 'read' | 'read-write'
  /** Explicit shared-user workbench access is distinct from a workspace-limited view. */
  readonly bundledBrowser?: boolean
  readonly resourceScope?: 'workspace' | 'workbench'
  readonly signal: AbortSignal
  readonly assertCurrent: () => void
}

export interface ExtensionWorkbenchDomain {
  request(scope: ExtensionWorkbenchScope, request: unknown): Promise<unknown> | unknown
  subscribe?(scope: ExtensionWorkbenchScope, listener: (value: unknown) => void): () => void
}

// This dispatch table binds three existing product owners. It is not an IPC channel
// forwarding mechanism or a package-executable service registration interface.
const domains = new Map<ExtensionWorkbenchCapability, ExtensionWorkbenchDomain>()
export function installExtensionWorkbenchDomain(capability: ExtensionWorkbenchCapability, domain: ExtensionWorkbenchDomain): () => void {
  domains.set(capability, domain)
  return () => { if (domains.get(capability) === domain) domains.delete(capability) }
}
export function getExtensionWorkbenchDomain(capability: ExtensionWorkbenchCapability): ExtensionWorkbenchDomain {
  const domain = domains.get(capability)
  if (!domain) throw new Error('extension_workbench_domain_unavailable')
  return domain
}
