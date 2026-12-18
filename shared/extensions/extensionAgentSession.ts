// SPDX-License-Identifier: MPL-2.0
export function hasExtensionAgentProfile(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.workspaceContext === 'disabled' && metadata.sessionProfile === 'extension-agent'
    && typeof metadata.extensionInstallationId === 'string'
}
