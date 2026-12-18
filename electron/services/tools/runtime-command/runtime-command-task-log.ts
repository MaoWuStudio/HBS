// SPDX-License-Identifier: MPL-2.0
import {
  closeRuntimeCommandEvidenceLog,
  prepareRuntimeCommandEvidenceLogTarget,
  runtimeCommandEvidenceLogSize,
  syncRuntimeCommandEvidenceLog,
  type RuntimeCommandEvidenceLogTarget,
  writeRuntimeCommandEvidenceBytes,
  writeRuntimeCommandEvidenceBytesWithBackpressure,
  writeRuntimeCommandEvidenceText,
} from './runtime-command-evidence-log'

export interface RuntimeCommandLogTarget {
  taskId: string
  evidence: RuntimeCommandEvidenceLogTarget
}

export const runtimeCommandLogTargets = new Map<string, RuntimeCommandLogTarget>()

export const runtimeCommandLogClosures = new Map<string, Promise<void>>()

export function countLogLineBreaks(text: string) {
  return text.match(/\r\n|\r|\n/g)?.length ?? 0
}

export function estimateVisibleLineCount(text: string | undefined) {
  if (!text) return 0
  return Math.max(1, text.split(/\r\n|\r|\n/).length)
}

export async function resolveLogTarget(taskId: string): Promise<RuntimeCommandLogTarget> {
  await runtimeCommandLogClosures.get(taskId)
  const target: RuntimeCommandLogTarget = {
    taskId,
    evidence: await prepareRuntimeCommandEvidenceLogTarget(taskId),
  }
  runtimeCommandLogTargets.set(taskId, target)
  return target
}

export async function closeRuntimeCommandLogTarget(taskId: string, remove = false): Promise<void> {
  const target = runtimeCommandLogTargets.get(taskId)
  if (!target) return
  if (remove) {
    runtimeCommandLogTargets.delete(taskId)
  }
  const closing = (async () => {
    try {
      await closeRuntimeCommandEvidenceLog(target.evidence)
    } catch {
      // The descriptor is advisory after the write path has already settled.
    }
  })()
  if (remove) runtimeCommandLogClosures.set(taskId, closing)
  try {
    await closing
  } finally {
    if (remove && runtimeCommandLogClosures.get(taskId) === closing) {
      runtimeCommandLogClosures.delete(taskId)
    }
  }
}

export function writeLogLine(target: RuntimeCommandLogTarget, text: string) {
  writeRuntimeCommandEvidenceText(target.evidence, text)
}

export function writeLogBytes(target: RuntimeCommandLogTarget, bytes: Buffer) {
  // Preserve the complete native stdout/stderr byte stream in the Host-owned
  // evidence log. Decoding is a separate, bounded UI/model projection concern.
  writeRuntimeCommandEvidenceBytes(target.evidence, bytes)
}

export function writeLogTextWithBackpressure(
  target: RuntimeCommandLogTarget,
  text: string,
): Promise<void> {
  return text
    ? writeRuntimeCommandEvidenceBytesWithBackpressure(target.evidence, Buffer.from(text, 'utf8'))
    : Promise.resolve()
}

export function runtimeCommandLogSize(target: RuntimeCommandLogTarget) {
  return runtimeCommandEvidenceLogSize(target.evidence)
}

export function syncRuntimeCommandLog(target: RuntimeCommandLogTarget): Promise<void> {
  return syncRuntimeCommandEvidenceLog(target.evidence)
}
