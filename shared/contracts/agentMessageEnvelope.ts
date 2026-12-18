// SPDX-License-Identifier: MPL-2.0
/** Serializable delivery between personal-assistant sessions. */
export interface AgentMessageEnvelope {
  version: 1
  id: string
  fromSessionId: string
  toSessionId: string
  kind: 'delegation' | 'report' | 'reminder' | 'missed-call'
  text: string
  createdAt: number
  correlationId?: string
}
