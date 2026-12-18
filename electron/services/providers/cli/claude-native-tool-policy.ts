// SPDX-License-Identifier: MPL-2.0
export function buildClaudeCliNativeToolPolicyArgs(nativeToolsDisabled: boolean): string[] {
  if (!nativeToolsDisabled) return []
  return [
    '--tools', '',
    '--mcp-config', '{"mcpServers":{}}',
    '--strict-mcp-config',
    '--setting-sources=',
  ]
}
