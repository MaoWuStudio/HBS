// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type {
  RuntimeLifecyclePostToolBindingInput,
  RuntimeLifecycleQualityGateInput,
} from '@shared/runtime/lifecycle/runtimeLifecycleSpine'
import { sanitizeRuntimeQualityGateHandoffForModel } from './runtime-capability-provider-projection'

const MUTATING_RUNTIME_CAPABILITY_NAMES = new Set([
  'file_write',
  'file_edit',
  'file_move',
  'file_rename',
  'file_delete',
])

export function runtimeCapabilityReadbackForLifecycle(
  result: RuntimeCapabilityExecutionResult,
): RuntimeLifecyclePostToolBindingInput | undefined {
  if (!MUTATING_RUNTIME_CAPABILITY_NAMES.has(result.capabilityName)) {
    return undefined
  }
  if (result.status !== 'completed') {
    return { required: false, status: 'not_applicable' }
  }
  const data = readRuntimeCapabilityOutputData(result.output)
  const summary = data
    ? readRuntimeCapabilityReadbackSummary(data, result.capabilityName)
    : undefined
  if (!summary) {
    return {
      required: true,
      status: 'pending',
      blockers: ['readback.missing'],
    }
  }
  const readback = isRecord(summary.readback) ? summary.readback : null
  const status = mapRuntimeLifecycleReadbackStatus(readback)
  return {
    required: true,
    status,
    refs: runtimeCapabilityReadbackRefs(summary),
    blockers: status === 'failed' || status === 'blocked' || status === 'unknown'
      ? [`readback.${status}`]
      : [],
  }
}

export function runtimeCapabilityQualityGateForLifecycle(
  result: RuntimeCapabilityExecutionResult,
): RuntimeLifecycleQualityGateInput | undefined {
  const data = readRuntimeCapabilityOutputData(result.output)
  if (!data || !isRecord(data.qualityGate)) {
    return undefined
  }
  const safeQualityGate = sanitizeRuntimeQualityGateHandoffForModel(data.qualityGate)
  if (!isRecord(safeQualityGate)) {
    return undefined
  }
  const rawStatus = readStringEnum(safeQualityGate.status, ['none', 'pending', 'running', 'passed', 'failed', 'blocked'] as const)
  const status = mapRuntimeLifecycleQualityGateStatus(rawStatus)
  const requiredCount = readFiniteNumber(safeQualityGate.required)
  const required = status === 'not_required'
    ? false
    : typeof requiredCount === 'number'
      ? requiredCount > 0
      : true
  const nextChecks = Array.isArray(safeQualityGate.nextChecks)
    ? safeQualityGate.nextChecks.filter(isRecord)
    : []
  const checkRefs = nextChecks
    .flatMap((check) => [
      typeof check.templateId === 'string' ? check.templateId : undefined,
      typeof check.kind === 'string' ? `quality-gate:${check.kind}` : undefined,
    ])
    .filter((value): value is string => Boolean(value))
  return {
    required,
    status,
    checkRefs,
    blockers: status === 'failed' || status === 'blocked'
      ? [`quality_gate.${status}`]
      : [],
  }
}

function readRuntimeCapabilityOutputData(output: unknown): Record<string, unknown> | undefined {
  return isRecord(output) && isRecord(output.data) ? output.data : undefined
}

function readRuntimeCapabilityReadbackSummary(
  data: Record<string, unknown>,
  capabilityName: string,
): Record<string, unknown> | undefined {
  const preferredKey = capabilityName === 'file_write' || capabilityName === 'file_edit'
    ? 'writeSummary'
    : capabilityName === 'file_move'
      ? 'moveSummary'
      : capabilityName === 'file_rename'
        ? 'renameSummary'
        : capabilityName === 'file_delete'
          ? 'deleteSummary'
          : undefined
  const preferred = preferredKey && isRecord(data[preferredKey]) ? data[preferredKey] : undefined
  if (preferred) {
    return preferred
  }
  for (const key of ['writeSummary', 'moveSummary', 'renameSummary', 'deleteSummary']) {
    if (isRecord(data[key])) {
      return data[key]
    }
  }
  return undefined
}

function mapRuntimeLifecycleReadbackStatus(readback: Record<string, unknown> | null): RuntimeLifecyclePostToolBindingInput['status'] {
  if (!readback) {
    return 'pending'
  }
  if (readback.verified === true) {
    return 'passed'
  }
  if (readback.verified === 'metadata') {
    return 'bound'
  }
  const status = typeof readback.status === 'string' ? readback.status : ''
  if (/^(content_match|moved|renamed|deleted)$/.test(status)) {
    return 'passed'
  }
  if (/^(metadata_match|metadata_only)$/.test(status)) {
    return 'bound'
  }
  if (/^(failed|mismatch)$/.test(status)) {
    return 'failed'
  }
  if (status === 'blocked') {
    return 'blocked'
  }
  return 'unknown'
}

function runtimeCapabilityReadbackRefs(summary: Record<string, unknown>): string[] {
  const refs = [
    summary.workspaceFile,
    summary.sourceFile,
    summary.destinationFile,
    summary.sourcePath,
    summary.destinationPath,
  ]
    .map((value) => readSafeWorkspaceRelativePath(value))
    .filter((value): value is string => Boolean(value))
  return [...new Set(refs)].slice(0, 6)
}

function mapRuntimeLifecycleQualityGateStatus(
  status: 'none' | 'pending' | 'running' | 'passed' | 'failed' | 'blocked' | undefined,
): RuntimeLifecycleQualityGateInput['status'] {
  switch (status) {
    case 'none':
      return 'not_required'
    case 'passed':
      return 'passed'
    case 'failed':
      return 'failed'
    case 'blocked':
      return 'blocked'
    case 'pending':
    case 'running':
      return 'pending'
    default:
      return 'unknown'
  }
}

function readStringEnum<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T[number] : undefined
}

function readSafeWorkspaceRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.length > 512) {
    return undefined
  }
  if (
    normalized.startsWith('/')
    || /^[A-Za-z]:\//.test(normalized)
    || normalized.split('/').some((segment) => segment === '..')
    || /[\r\n;&|`$<>]/.test(normalized)
    || /(?:^|\s)--[A-Za-z0-9_-]+/.test(normalized)
    || /^(?:npm|npx|git|curl|powershell|pwsh|cmd|node)\s/i.test(normalized)
  ) {
    return undefined
  }
  return normalized
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
