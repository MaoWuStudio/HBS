// SPDX-License-Identifier: MPL-2.0
const issued = new WeakSet<object>()
const currentInstances = new Map<string, string>()
let sequence = 0

function currentInstanceId(sessionId: string) {
  const existing = currentInstances.get(sessionId)
  if (existing) return existing
  sequence += 1
  const instanceId = sequence.toString(16).padStart(32, '0')
  currentInstances.set(sessionId, instanceId)
  return instanceId
}

export function issueTestHbsSessionSecurityInstanceSnapshot(sessionId: string) {
  const instanceId = currentInstanceId(sessionId)
  const snapshot = Object.freeze({
    schemaVersion: 1 as const,
    sessionId,
    instanceId,
    instanceDigest: `sha256:${instanceId.repeat(2)}` as const,
  })
  issued.add(snapshot)
  return snapshot
}

function isIssued(value: unknown): value is Readonly<{
  schemaVersion: 1
  sessionId: string
  instanceId: string
  instanceDigest: `sha256:${string}`
}> {
  return Boolean(value) && typeof value === 'object' && issued.has(value as object)
}

function revalidate(value: unknown, expectedSessionId?: unknown) {
  return isIssued(value)
    && value.sessionId === (expectedSessionId ?? value.sessionId)
    && currentInstances.get(value.sessionId) === value.instanceId
}

export function rotateTestHbsSessionSecurityInstance(sessionId: string) {
  currentInstances.delete(sessionId)
  return currentInstanceId(sessionId)
}

export function removeTestHbsSessionSecurityInstance(sessionId: string) {
  return currentInstances.delete(sessionId)
}

export function resetTestHbsSessionSecurityInstances() {
  currentInstances.clear()
  sequence = 0
}

export const sessionSecurityInstanceModuleStub = Object.freeze({
  captureHbsSessionSecurityInstanceSnapshot: (sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return Object.freeze({
        status: 'unavailable' as const,
        reasonCode: 'hbs_permission_session_id_invalid' as const,
      })
    }
    return Object.freeze({
      status: 'ready' as const,
      snapshot: issueTestHbsSessionSecurityInstanceSnapshot(sessionId.trim()),
    })
  },
  isIssuedHbsSessionSecurityInstanceSnapshot: isIssued,
  revalidateHbsSessionSecurityInstanceSnapshot: revalidate,
})
