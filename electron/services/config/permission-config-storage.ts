// SPDX-License-Identifier: MPL-2.0
/** Stable on-disk keys. Runtime names describe HBS ownership; existing settings need no migration. */
const PERMISSION_STORAGE_KEYS = {
  newSessionPermissionMode: 'codexNewSessionPermissionMode',
  newSessionPermissionProfileId: 'codexNewSessionPermissionProfileId',
  newSessionApprovalPolicy: 'codexNewSessionApprovalPolicy',
  newSessionApprovalReviewer: 'codexNewSessionApprovalReviewer',
  fullAccessConfirmationGrant: 'codexFullAccessConfirmationGrant',
  sandbox: 'codexSandbox',
  mcpToolApprovals: 'codexMcpToolApprovals',
  execPolicyAllowPrefixes: 'codexExecPolicyAllowPrefixes',
  execPolicyHostExecutables: 'codexExecPolicyHostExecutables',
  execPolicyNetworkRules: 'codexExecPolicyNetworkRules',
  permissionRequestHooks: 'codexPermissionRequestHooks',
} as const

function projectKeys(document: Readonly<Record<string, unknown>>, stored: boolean): Record<string, unknown> {
  const result = { ...document }
  for (const [runtimeKey, storageKey] of Object.entries(PERMISSION_STORAGE_KEYS)) {
    const [from, to] = stored ? [runtimeKey, storageKey] : [storageKey, runtimeKey]
    if (!Object.prototype.hasOwnProperty.call(result, from)) continue
    if (Object.prototype.hasOwnProperty.call(result, to)
        && JSON.stringify(result[from]) !== JSON.stringify(result[to])) {
      throw new Error('hbs_permission_config_storage_conflict')
    }
    result[to] = result[from]
    delete result[from]
  }
  return result
}

export function readPermissionConfigStorage(document: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return projectKeys(document, false)
}

export function writePermissionConfigStorage(document: object): Record<string, unknown> {
  return projectKeys(document as Readonly<Record<string, unknown>>, true)
}
