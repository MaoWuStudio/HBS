// SPDX-License-Identifier: MPL-2.0
export type RuntimeCapabilityDiagnosticPersistencePlan =
  | Readonly<{
      status: 'not_persisted'
      emitBridge: false
      persistCarrier: false
    }>
  | Readonly<{
      status: 'record'
      emitBridge: boolean
      persistCarrier: boolean
    }>

export function resolveRuntimeCapabilityDiagnosticPersistencePlan(input: Readonly<{
  shouldPersist: boolean
  shouldEmitBridge: boolean
  sessionId?: string
  attachmentTarget?: string
}>): RuntimeCapabilityDiagnosticPersistencePlan {
  if (!input.shouldPersist) {
    return { status: 'not_persisted', emitBridge: false, persistCarrier: false }
  }
  const sessionId = input.sessionId?.trim()
  const attachmentTarget = input.attachmentTarget?.trim()
  return {
    status: 'record',
    emitBridge: input.shouldEmitBridge && Boolean(attachmentTarget),
    persistCarrier: Boolean(sessionId),
  }
}
