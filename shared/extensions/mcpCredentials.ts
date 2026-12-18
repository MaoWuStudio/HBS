// SPDX-License-Identifier: MPL-2.0
export interface McpCredentialSummary {
  id: string
  name: string
  configured: true
}

export interface McpCredentialWrite {
  id?: string
  name: string
  value: string
}

export type McpEnvClassification = { kind: 'plain' } | { kind: 'credential' }
