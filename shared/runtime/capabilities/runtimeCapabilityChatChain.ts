// SPDX-License-Identifier: MPL-2.0
import { appendChatMessages, beginMessageArrayUpdate, unchangedMessagePrefix } from '../../chat/messageArrayUpdate'
import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import { readMcpDiagnosticState } from '../../extensions/mcp'
import {
  parseRuntimeCapabilityModelVisibleResult,
  type RuntimeCapabilityModelVisibleResult,
} from '../../providers/runtimeCapabilityResultTranscript'
import {
  normalizeProviderToolCallReference,
  validateProviderToolCallReference,
} from '../../providers/providerToolCallReference'
import type { ProviderToolCallReference } from '../../providers/providerToolCallReferenceContract'
import type { RuntimeCapabilityDiagnosticOrderAnchor } from './runtimeCapabilityExecutionBridgePayload'
import {
  projectReadbackDiffLinesForDisplay,
  redactSensitiveReadbackText,
} from '../readback/runtimeReadbackRedaction'
import type { WorkspaceTextDiffLine } from '../../workspace/workspaceTextDiff'
import { projectWebSourceUrl } from '../readback/webSourceUrl'
import { projectWebSources } from '../readback/webSources'
import { sanitizeRuntimeCommandTerminalText } from '../../commands/runtimeCommandTerminalText'
import { projectWindowsCommandSandboxSetupDiagnostics } from '../../commands/windowsCommandSandboxDiagnostics'
import { projectHbsCommandApprovalEvidence } from '../../permissions/commandApprovalEvidence'

export type RuntimeCapabilityChainItem = {
  id: string
  traceId?: string
  capabilityId: string
  capabilityName: string
  capabilityKind?: string
  status: string
  ok: boolean
  durationMs?: number
  error?: string
  dispatch?: {
    target?: string
    handler?: string
    toolName?: string
    serverId?: string
  }
  outputSummary?: Record<string, unknown>
  modelVisibleResult?: RuntimeCapabilityModelVisibleResult
  providerToolCallRef?: ProviderToolCallReference
  orderAnchor?: RuntimeCapabilityDiagnosticOrderAnchor
  diagnostic?: Record<string, unknown>
  timestamp?: number
}

type RuntimeCapabilityHydrationSnapshot = {
  input: readonly ChatMessage[]
  output: ChatMessage[]
  additionsByAssistant: Map<string, RuntimeCapabilityChainItem[]>
  assistantCount: number
  danglingAttachedAssistantIds: ReadonlySet<string>
}

const MAX_RECENT_RUNTIME_CAPABILITY_SNAPSHOTS = 4
const hydratedRuntimeCapabilityChainsCache = new WeakMap<readonly ChatMessage[], RuntimeCapabilityHydrationSnapshot>()
const runtimeCapabilityChainItemCache = new WeakMap<ChatMessage, RuntimeCapabilityChainItem | null>()
// A view or Store owns its message window. Recency can reuse a live window for
// incremental updates without keeping evicted transcripts or hydrated copies alive.
const recentRuntimeCapabilityHydrationSnapshots: WeakRef<RuntimeCapabilityHydrationSnapshot>[] = []

const NON_UNIQUE_RUNTIME_CAPABILITY_EXECUTION_IDS = new Set([
  'tool.call_requested',
  'tool.call_blocked',
  'tool.call_completed',
  'runtime.finalized',
  'runtime.failed',
])
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readSafeHttpDisplayUrl(value: unknown): string | undefined {
  return projectWebSourceUrl(readString(value))
}

function normalizeOrderAnchor(value: unknown): RuntimeCapabilityDiagnosticOrderAnchor | undefined {
  if (!isRecord(value)) return undefined
  const segmentIndex = readFiniteNumber(value.segmentIndex)
  const ordinal = readFiniteNumber(value.ordinal)
  const textOffset = readFiniteNumber(value.textOffset)
  if (
    segmentIndex === undefined
    || ordinal === undefined
    || !Number.isSafeInteger(segmentIndex)
    || segmentIndex < 0
    || !Number.isSafeInteger(ordinal)
    || ordinal < 0
    || (
      textOffset !== undefined
      && (!Number.isSafeInteger(textOffset) || textOffset < 0)
    )
  ) return undefined
  return {
    segmentIndex,
    ordinal,
    ...(textOffset !== undefined ? { textOffset } : {}),
  }
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function normalizeRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function normalizeDispatch(value: unknown): RuntimeCapabilityChainItem['dispatch'] | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const dispatch = {
    target: readString(value.target),
    handler: readString(value.handler),
    toolName: readString(value.toolName),
    serverId: readString(value.serverId),
  }
  return Object.values(dispatch).some(Boolean) ? dispatch : undefined
}

function normalizeSafeRecord(value: Record<string, unknown>): Record<string, unknown> | undefined {
  return Object.keys(value).length > 0 ? value : undefined
}

function normalizeOutputSummary(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const summary: Record<string, unknown> = {}
  const copyString = (key: string) => {
    const text = readString(value[key])
    if (text) {
      summary[key] = text
    }
  }
  const copyBoundedString = (key: string, maxChars: number) => {
    const text = readString(value[key])
    if (text) {
      summary[key] = text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
    }
  }
  const copyRedactedBoundedString = (
    key: string,
    maxChars: number,
    displayPath?: string,
  ) => {
    const text = readString(value[key])
    if (!text) return
    const terminalText = sanitizeRuntimeCommandTerminalText(text)
    if (!terminalText.trim()) return
    const capped = terminalText.length > maxChars
      ? `${terminalText.slice(0, maxChars - 1)}…`
      : terminalText
    const redaction = redactSensitiveReadbackText(capped, { path: displayPath })
    summary[key] = redaction.text
    if (redaction.redacted) summary[`${key}Redacted`] = true
  }
  const copySafeCode = (key: string) => {
    const text = readString(value[key])
    if (text && /^[a-z0-9_:-]{1,96}$/i.test(text)) {
      summary[key] = text
    }
  }
  const copyNumber = (key: string) => {
    const number = readFiniteNumber(value[key])
    if (number !== undefined) {
      summary[key] = number
    }
  }
  const copyBoolean = (key: string) => {
    const bool = readBoolean(value[key])
    if (bool !== undefined) {
      summary[key] = bool
    }
  }
  const copyRelativePath = (key: string) => {
    const text = readString(value[key])
    if (text && !isLikelyAbsoluteDisplayPath(text)) {
      summary[key] = text
    }
  }
  const copyHttpDisplayUrl = (key: string) => {
    const url = readSafeHttpDisplayUrl(value[key])
    if (url) {
      summary[key] = url
    }
  }
  const copyRelativePathList = (key: string, maxItems: number) => {
    const entries: string[] | undefined = Array.isArray(value[key]) ? [] : undefined
    if (entries) {
      for (const rawEntry of value[key] as unknown[]) {
        const entry = readString(rawEntry)
        if (entry && !isLikelyAbsoluteDisplayPath(entry)) {
          entries.push(entry)
          if (entries.length >= maxItems) break
        }
      }
    }
    if (entries) {
      summary[key] = entries
    }
  }
  const copySandboxDisplayLabels = () => {
    const labels = normalizeSandboxDisplayLabels(value.sandboxDisplayLabels)
    if (labels) {
      summary.sandboxDisplayLabels = labels
    }
  }

  copyBoolean('ok')
  copyBoolean('backgrounded')
  copyBoolean('isError')
  copyBoolean('recoveryAvailable')
  copyBoolean('listEntriesTruncated')
  copyString('toolName')
  copyString('serverId')
  const mcpDiagnostic = readMcpDiagnosticState(value.mcpDiagnostic)
  if (mcpDiagnostic) summary.mcpDiagnostic = mcpDiagnostic
  copyString('status')
  copyString('taskId')
  copyString('taskStatus')
  copyString('signal')
  copyString('operation')
  copyString('effect')
  copyString('templateId')
  copyString('clarificationStatus')
  copySafeCode('semanticStatus')
  copySafeCode('semanticReasonCode')
  if (readString(value.toolName) === 'run_command') {
    copyBoundedString('displayCommand', 500)
    const approvalEvidence = projectHbsCommandApprovalEvidence(value.approvalEvidence)
    if (approvalEvidence) summary.approvalEvidence = approvalEvidence
  }
  copySafeCode('reasonCode')
  copyNumber('clarificationQuestionCount')
  copyNumber('clarificationAnsweredCount')
  copyNumber('durationMs')
  copyNumber('outputBytes')
  copyNumber('outputLines')
  copyNumber('contentItems')
  copyNumber('entries')
  copyNumber('matches')
  copyNumber('contentLength')
  copyNumber('replaced')
  copyNumber('matchCount')
  copyNumber('foregroundTimeoutMs')
  copyNumber('timeoutMs')
  copyNumber('stallWatchdogMs')
  copyNumber('maxOutputBytes')
  if (readString(value.toolName) === 'file_read') {
    copyBoolean('windowed')
    copyBoolean('hasMore')
    copyNumber('startLine')
    copyNumber('endLine')
    copyNumber('totalLines')
    copyNumber('nextStartLine')
  }
  if (readString(value.toolName) === 'web_fetch') {
    copyHttpDisplayUrl('url')
    copyHttpDisplayUrl('finalUrl')
    copyBoundedString('title', 200)
    copyNumber('statusCode')
    copyNumber('bytes')
  }
  if (readString(value.toolName) === 'web_search') {
    copyNumber('resultCount')
    copyString('providerId')
    summary.results = projectWebSources(value.results)
  }

  // 相对路径字段：仅当确实是工作区相对路径时才放行，绝对路径一律拦截（不泄露 absolute workspacePath）。
  copyRelativePath('path')
  copyRelativePath('workspaceFile')
  copyRelativePath('sourceFile')
  copyRelativePath('destinationFile')
  if (readString(value.toolName) === 'list_files') {
    copyRelativePathList('listEntries', 80)
  }

  // 命令字符串只对只读命令（已过白名单）放行；run_command 等受管命令绝不透出原始命令。
  const normalizedToolName = readString(value.toolName)
  const displayPath = readString(value.workspaceFile) ?? readString(value.path)
  if (normalizedToolName === 'run_read_only_command') {
    copyString('command')
  }
  if (normalizedToolName === 'run_command' || normalizedToolName === 'run_read_only_command') {
    copyRedactedBoundedString('stdoutPreview', 16_000, displayPath)
    copyRedactedBoundedString('stderrPreview', 16_000, displayPath)
    copyRedactedBoundedString('outputTailPreview', 16_000, displayPath)
    copyNumber('maxOutputPreviewBytes')
    copyNumber('previewBytes')
    copyNumber('producedOutputBytes')
    copyBoolean('previewTruncated')
    copyBoolean('stdoutPreviewTruncated')
    copyBoolean('stderrPreviewTruncated')
    copyBoolean('outputTailPreviewTruncated')
    copyBoolean('localEvidenceTruncated')
    copyBoolean('outputTruncated')
    const targetProcessSpawnState = readString(value.targetProcessSpawnState)
    if (
      targetProcessSpawnState === 'not_started'
      || targetProcessSpawnState === 'started'
      || targetProcessSpawnState === 'unknown'
    ) {
      summary.targetProcessSpawnState = targetProcessSpawnState
    }
    copyBoolean('targetProcessFinalStateKnown')
    if (normalizedToolName === 'run_command') {
      Object.assign(summary, projectWindowsCommandSandboxSetupDiagnostics(value) ?? {})
    }
  }
  if ([
    'run_command',
    'run_read_only_command',
    'run_verification_command',
    'run_workspace_command',
  ].includes(readString(value.toolName) ?? '')) {
    copySandboxDisplayLabels()
  }

  // 冻结的文件内容 / diff：用户展开时回放那次调用的真实内容/变更（前端按需渲染）。
  // 读时兜底脱敏：旧版本可能已把未脱敏的整文件内容/diff 持久化进消息 meta。
  const content = readString(value.content)
  if (content) {
    const redaction = redactSensitiveReadbackText(content, { path: displayPath })
    summary.content = redaction.text
    if (redaction.redacted || readBoolean(value.contentRedacted) === true) {
      summary.contentRedacted = true
    }
  }
  const editDiff = normalizeFrozenEditDiff(value.editDiff, displayPath)
  if (editDiff) {
    summary.editDiff = editDiff
  }
  copySafeCode('readbackStatus')

  if (value.exitCode === null || typeof value.exitCode === 'number') {
    summary.exitCode = value.exitCode
  }

  return normalizeSafeRecord(summary)
}

function normalizeSandboxDisplayLabels(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  // Receipt authentication is Main-local and cannot survive ordinary JSON.
  // Reject the retired serializable provenance claim instead of replaying it
  // as authenticated native evidence.
  if (Object.hasOwn(value, 'source') && value.source === 'native_evidence') return undefined
  if (
    value.canFallbackToUnsandboxed !== false
    || typeof value.osSandbox !== 'boolean'
    || typeof value.networkBlocked !== 'boolean'
  ) {
    return undefined
  }
  // The Windows profile branch is replay-only for persisted pre-retirement
  // command facts; it must not be used to authorize or describe a new run.
  const hbsHostPolicy = value.profile === 'hbs-host-policy'
  const hostFullAccess = value.profile === 'host-full-access'
  const windowsSandbox = value.profile === 'windows-os-sandbox'
  if (!hbsHostPolicy && !hostFullAccess && !windowsSandbox) return undefined
  const windowsBackendKind = value.backendKind === 'codex_native_windows_elevated'
    || value.backendKind === 'codex_native_windows_unelevated'
    || value.backendKind === 'windows_restricted_token_write_restricted'
    || value.backendKind === 'write_restricted_capability'
    || value.backendKind === 'windows_restricted_token_job_acl'
    || value.backendKind === 'unavailable'
    ? value.backendKind
    : undefined
  if (windowsSandbox && value.backendKind !== undefined && !windowsBackendKind) return undefined
  const hbsSharedProfile = value.sharedProfile === 'read-only' || value.sharedProfile === 'workspace-write'
    ? value.sharedProfile
    : undefined
  const expectedHbsFilesystemIsolation = hbsSharedProfile === 'read-only'
    ? 'hbs_host_policy_read_only'
    : hbsSharedProfile === 'workspace-write'
      ? 'hbs_host_policy_workspace_write'
      : undefined
  if (hbsHostPolicy && (
    !hbsSharedProfile
    || value.backendKind !== 'hbs_host_policy'
    || value.status !== 'ready'
    || value.source !== 'host_policy'
    || value.osSandbox !== false
    || value.networkBlocked !== false
    || value.networkIsolation !== 'unavailable'
    || value.filesystemIsolation !== expectedHbsFilesystemIsolation
    || value.childProcessContainment !== 'contained'
  )) {
    return undefined
  }
  const explicitHostFullAccess = value.backendKind === 'explicit_host_full_access'
  const currentNativeFullAccess = explicitHostFullAccess
    && value.status === 'ready'
    && !Object.hasOwn(value, 'source')
    && value.networkBlocked === false
    && value.networkIsolation === 'not_enforced'
    && value.filesystemIsolation === 'none_full_host_access'
    && value.childProcessContainment === 'contained'
    && value.childProcessesContained === true
  const legacyPolicyFullAccess = explicitHostFullAccess
    && value.status === 'ready'
    && value.source === 'host_policy'
    && value.networkBlocked === false
    && value.networkIsolation === 'unavailable'
    && value.filesystemIsolation === 'none_full_host_access'
    && value.childProcessContainment === 'unknown'
    && value.childProcessesContained === undefined
  if (hostFullAccess && (
    value.osSandbox !== false
    || value.networkBlocked !== false
    || value.sharedProfile !== 'full-access'
    || (
      value.backendKind !== 'host_broker_unsandboxed'
      && value.backendKind !== 'host_direct_unsandboxed'
      && !explicitHostFullAccess
    )
    || (!explicitHostFullAccess && value.networkIsolation !== 'unavailable')
    || (
      value.filesystemIsolation !== 'none_full_host_access'
      && value.filesystemIsolation !== 'not_started'
      && value.filesystemIsolation !== 'unknown'
    )
    || (
      value.childProcessContainment !== 'contained'
      && value.childProcessContainment !== 'not_started'
      && value.childProcessContainment !== 'unknown'
    )
    || (value.backendKind === 'host_direct_unsandboxed' && value.childProcessContainment === 'contained')
    || (explicitHostFullAccess && !currentNativeFullAccess && !legacyPolicyFullAccess)
  )) {
    return undefined
  }
  const parsedFilesystemIsolation = normalizeFilesystemIsolationLabel(value.filesystemIsolation)
  if (
    windowsSandbox
    && parsedFilesystemIsolation
    && !isWindowsSandboxFilesystemIsolationLabel(parsedFilesystemIsolation)
  ) {
    return undefined
  }
  const filesystemIsolation = windowsBackendKind === 'write_restricted_capability'
    ? downgradeLegacyFilesystemIsolationLabel(parsedFilesystemIsolation)
    : parsedFilesystemIsolation
  const currentWindowsSharedProfile = value.sharedProfile === 'read-only'
    || value.sharedProfile === 'workspace-write'
    ? value.sharedProfile
    : undefined
  const expectedCurrentFilesystemIsolation = currentWindowsSharedProfile === 'read-only'
    ? 'acl_and_write_restricted_token_read_only'
    : currentWindowsSharedProfile === 'workspace-write'
      ? 'acl_and_write_restricted_token_workspace_write'
      : undefined
  const elevatedCurrentNetworkIsolation = value.networkIsolation === 'managed_proxy_offline_account'
    ? value.networkBlocked === false ? 'managed_proxy_offline_account' : undefined
    : value.networkBlocked === true
      ? 'windows_firewall_offline_account'
      : 'online_account'
  const currentNativeChildProcessProjection = (
    value.childProcessContainment === 'contained'
    && value.childProcessesContained === true
  ) || (
    value.childProcessContainment === 'unknown'
    && value.childProcessesContained === undefined
  )
  const currentNativeElevated = windowsSandbox
    && windowsBackendKind === 'codex_native_windows_elevated'
  if (currentNativeElevated && (
    !expectedCurrentFilesystemIsolation
    || !elevatedCurrentNetworkIsolation
    || value.status !== 'ready'
    || Object.hasOwn(value, 'source')
    || value.osSandbox !== true
    || value.networkIsolation !== elevatedCurrentNetworkIsolation
    || filesystemIsolation !== expectedCurrentFilesystemIsolation
    || !currentNativeChildProcessProjection
    || value.restrictedTokenAttached !== true
    || value.writeRestrictedFlagSet !== true
    || value.writeRestrictedSemanticsProven !== true
  )) return undefined
  const currentNativeUnelevated = windowsSandbox
    && windowsBackendKind === 'codex_native_windows_unelevated'
  if (currentNativeUnelevated && (
    !expectedCurrentFilesystemIsolation
    || value.status !== 'ready'
    || Object.hasOwn(value, 'source')
    || value.osSandbox !== true
    || value.networkBlocked !== false
    || (value.networkIsolation !== 'environment_offline_controls'
      && value.networkIsolation !== 'enabled')
    || filesystemIsolation !== expectedCurrentFilesystemIsolation
    || !currentNativeChildProcessProjection
    || value.restrictedTokenAttached !== true
    || value.writeRestrictedFlagSet !== true
    || value.writeRestrictedSemanticsProven !== true
  )) return undefined
  const currentNativeWindows = currentNativeElevated || currentNativeUnelevated
  const desktopIsolation = value.desktopIsolation === 'private_desktop'
    || value.desktopIsolation === 'interactive_default_desktop'
    ? value.desktopIsolation
    : undefined
  if (value.desktopIsolation !== undefined && !desktopIsolation) return undefined
  const osSandbox = currentNativeWindows || (
    windowsSandbox
    && windowsBackendKind === 'windows_restricted_token_write_restricted'
    && value.status === 'ready'
    && (filesystemIsolation === 'authorized_roots_readable_write_restricted'
      || filesystemIsolation === 'authorized_roots_readable_workspace_write')
    && value.childProcessContainment === 'contained'
  )
  if (
    windowsSandbox
    && (
      value.osSandbox !== osSandbox
      || (!currentNativeWindows && value.networkBlocked !== false)
      || (!currentNativeWindows && osSandbox && value.networkIsolation !== 'unavailable')
    )
  ) return undefined
  const out: Record<string, unknown> = {
    profile: hbsHostPolicy
      ? 'hbs-host-policy'
      : hostFullAccess
        ? 'host-full-access'
        : 'windows-os-sandbox',
    canFallbackToUnsandboxed: false,
    osSandbox,
    networkBlocked: currentNativeWindows ? value.networkBlocked : false,
  }
  if (hbsHostPolicy) {
    out.backendKind = 'hbs_host_policy'
  } else if (hostFullAccess) {
    out.backendKind = value.backendKind
  } else if (windowsBackendKind) {
    out.backendKind = windowsBackendKind
  }
  if (value.sharedProfile === 'read-only' || value.sharedProfile === 'workspace-write' || value.sharedProfile === 'full-access') {
    out.sharedProfile = value.sharedProfile
  }
  if (
    value.networkIsolation === 'unavailable'
    || value.networkIsolation === 'not_enforced'
    || value.networkIsolation === 'windows_firewall_offline_account'
    || value.networkIsolation === 'managed_proxy_offline_account'
    || value.networkIsolation === 'online_account'
    || value.networkIsolation === 'environment_offline_controls'
    || value.networkIsolation === 'enabled'
  ) {
    out.networkIsolation = value.networkIsolation
  }
  if (filesystemIsolation) {
    out.filesystemIsolation = filesystemIsolation
  }
  if (desktopIsolation) {
    out.desktopIsolation = desktopIsolation
  }
  if (
    value.childProcessContainment === 'contained'
    || value.childProcessContainment === 'not_started'
    || value.childProcessContainment === 'unknown'
    || value.childProcessContainment === 'unavailable'
  ) {
    out.childProcessContainment = value.childProcessContainment
  }
  if (windowsBackendKind === 'write_restricted_capability') {
    out.status = 'unavailable'
  } else if (value.status === 'ready' || value.status === 'unavailable') {
    out.status = value.status
  }
  if (
    value.source === 'host_policy'
    || value.source === 'internal_test'
  ) {
    out.source = value.source
  }
  const reasonCode = readString(value.reasonCode)
  if (reasonCode && /^[a-z0-9_:-]{1,160}$/i.test(reasonCode)) {
    out.reasonCode = reasonCode
  }
  if (currentNativeFullAccess) {
    out.childProcessesContained = true
  }
  if (hbsHostPolicy || hostFullAccess) return out
  copyBooleanLabel(out, value, 'restrictedTokenAttached')
  copyBooleanLabel(out, value, 'writeRestrictedFlagSet')
  copyBooleanLabel(out, value, 'writeRestrictedSemanticsProven')
  copyBooleanLabel(out, value, 'filesystemWriteConfinedToIsolatedRoot')
  copyBooleanLabel(out, value, 'childProcessesContained')
  return out
}

function normalizeFilesystemIsolationLabel(value: unknown): string | undefined {
  // Keep pre-correction labels replayable without promoting them to current
  // authorized-root proof. Current facts use the explicit labels below.
  if (value === 'workspace_read_only') return 'host_readable_write_restricted'
  if (value === 'workspace_write') return 'host_readable_workspace_write'
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'hbs_host_policy_read_only'
    || value === 'hbs_host_policy_workspace_write'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'acl_and_write_restricted_token_read_only'
    || value === 'acl_and_write_restricted_token_workspace_write'
    || value === 'none_full_host_access'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
    ? value
    : undefined
}

function downgradeLegacyFilesystemIsolationLabel(value: string | undefined): string | undefined {
  if (value === 'authorized_roots_readable_write_restricted') return 'host_readable_write_restricted'
  if (value === 'authorized_roots_readable_workspace_write') return 'host_readable_workspace_write'
  return value
}

function isWindowsSandboxFilesystemIsolationLabel(value: string): boolean {
  return value === 'authorized_roots_readable_write_restricted'
    || value === 'authorized_roots_readable_workspace_write'
    || value === 'host_readable_write_restricted'
    || value === 'host_readable_workspace_write'
    || value === 'acl_and_write_restricted_token_read_only'
    || value === 'acl_and_write_restricted_token_workspace_write'
    || value === 'not_started'
    || value === 'unknown'
    || value === 'unavailable'
}

function copyBooleanLabel(out: Record<string, unknown>, source: Record<string, unknown>, key: string) {
  const bool = readBoolean(source[key])
  if (bool !== undefined) {
    out[key] = bool
  }
}

function isLikelyAbsoluteDisplayPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
}

function normalizeFrozenEditDiff(value: unknown, displayPath: string | undefined): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.tooLarge === true) {
    return { tooLarge: true }
  }
  if (!Array.isArray(value.lines)) {
    return undefined
  }
  const lines = value.lines
    .filter(isRecord)
    .map((line) => {
      const type = readString(line.type)
      const out: WorkspaceTextDiffLine = {
        id: readString(line.id) ?? '',
        type: type === 'add' || type === 'remove' ? type : 'context',
        content: typeof line.content === 'string' ? line.content : '',
      }
      const oldLineNumber = readFiniteNumber(line.oldLineNumber)
      if (oldLineNumber !== undefined) out.oldLineNumber = oldLineNumber
      const newLineNumber = readFiniteNumber(line.newLineNumber)
      if (newLineNumber !== undefined) out.newLineNumber = newLineNumber
      return out
    })
  // 读时兜底：旧数据可能是未折叠未脱敏的整文件 diff；投影是幂等的，对新数据重复执行无副作用。
  const projected = projectReadbackDiffLinesForDisplay(lines, { path: displayPath })
  return {
    lines: projected.lines,
    additions: readFiniteNumber(value.additions) ?? 0,
    deletions: readFiniteNumber(value.deletions) ?? 0,
    truncated: readBoolean(value.truncated) === true,
    ...(projected.redacted || value.redacted === true ? { redacted: true } : {}),
  }
}

function normalizeDiagnostic(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  const diagnostic: Record<string, unknown> = {}
  const code = readString(value.code)
  const title = readString(value.title)
  const suggestion = readString(value.suggestion)
  const severity = readString(value.severity)
  if (code) diagnostic.code = code
  if (title) diagnostic.title = title
  if (suggestion) diagnostic.suggestion = suggestion
  if (severity) diagnostic.severity = severity
  return normalizeSafeRecord(diagnostic)
}

function parseLegacyRuntimeCapabilityContent(content: string): {
  capabilityName: string
  status: string
  ok: boolean
  error?: string
} | null {
  const normalized = content.replace(/\s+/g, ' ').trim()
  const match = normalized.match(/^Runtime capability\s+(.+?)[：:]\s*([^\n\r]+)$/i)
  if (!match) {
    return null
  }

  const statusLabel = match[1]?.trim().toLowerCase() ?? ''
  const capabilityName = match[2]?.trim()
  if (!capabilityName) {
    return null
  }

  if (statusLabel.includes('fail') || statusLabel.includes('error') || statusLabel.includes('失败')) {
    return { capabilityName, status: 'failed', ok: false }
  }
  return { capabilityName, status: 'completed', ok: true }
}

function readTraceSnapshot(message: ChatMessage): Record<string, unknown> | undefined {
  return normalizeRecord(message.meta?.runtimeTraceSnapshot)
}

function readTraceId(message: ChatMessage): string | undefined {
  return readString(readTraceSnapshot(message)?.traceId)
}

function buildRuntimeCapabilityItemId({
  executionId,
  traceId,
  messageId,
  capabilityId,
  timestamp,
}: {
  executionId?: string
  traceId?: string
  messageId: string
  capabilityId: string
  timestamp: number
}): string {
  if (executionId && !NON_UNIQUE_RUNTIME_CAPABILITY_EXECUTION_IDS.has(executionId)) {
    return executionId
  }

  if (traceId) {
    return traceId
  }

  return `${messageId}:${capabilityId}:${timestamp}`
}

function readTraceEvents(message: ChatMessage): Record<string, unknown>[] {
  const events = readTraceSnapshot(message)?.events
  return Array.isArray(events) ? events.filter(isRecord) : []
}

function readLastTraceData(message: ChatMessage): Record<string, unknown> | undefined {
  const events = readTraceEvents(message)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const data = normalizeRecord(events[index]?.data)
    if (data) {
      return data
    }
  }
  return undefined
}

function readFirstTraceOutput(message: ChatMessage): Record<string, unknown> | undefined {
  for (const event of readTraceEvents(message)) {
    const data = normalizeRecord(event.data)
    const output = normalizeRecord(data?.output)
    if (output) {
      return output
    }
  }
  return undefined
}

function readFirstTraceDiagnostic(message: ChatMessage): Record<string, unknown> | undefined {
  for (const event of readTraceEvents(message)) {
    const data = normalizeRecord(event.data)
    const diagnostic = normalizeRecord(data?.diagnostic)
    if (diagnostic) {
      return diagnostic
    }
  }
  return undefined
}

function readDurationFromTrace(message: ChatMessage): number | undefined {
  for (const event of readTraceEvents(message)) {
    const metrics = normalizeRecord(event.metrics)
    const durationMs = readFiniteNumber(metrics?.durationMs)
    if (durationMs !== undefined) {
      return durationMs
    }
  }
  return undefined
}

function readDispatchFromTrace(message: ChatMessage): RuntimeCapabilityChainItem['dispatch'] | undefined {
  for (const event of readTraceEvents(message)) {
    const data = normalizeRecord(event.data)
    const dispatch = normalizeDispatch(data?.dispatch)
    if (dispatch) {
      return dispatch
    }
  }
  return undefined
}

function buildRuntimeCapabilityChainItemFromSystemMessage(message: ChatMessage): RuntimeCapabilityChainItem | null {
  if (message.role !== 'system') {
    return null
  }
  const execution = normalizeRecord(message.meta?.runtimeCapabilityExecution)
  if (!execution) {
    if (!message.content.includes('Runtime capability')) {
      return null
    }
    const legacy = parseLegacyRuntimeCapabilityContent(message.content)
    if (!legacy) {
      return null
    }
    const timestamp = readFiniteNumber(message.timestamp) ?? Date.now()
    return {
      id: `legacy-runtime:${legacy.capabilityName}:${timestamp}`,
      capabilityId: `legacy-runtime:${legacy.capabilityName}`,
      capabilityName: legacy.capabilityName,
      status: legacy.status,
      ok: legacy.ok,
      timestamp,
    }
  }

  const traceData = readLastTraceData(message)
  const capabilityId = readString(execution.capabilityId) ?? readString(traceData?.capabilityId)
  const capabilityName = readString(execution.capabilityName) ?? readString(traceData?.capabilityName)
  const status = readString(execution.status) ?? readString(traceData?.status) ?? 'completed'
  if (!capabilityId || !capabilityName) {
    return null
  }

  const traceId = readTraceId(message)
  const timestamp = readFiniteNumber(message.timestamp) ?? Date.now()
  const ok = readBoolean(execution.ok) ?? readBoolean(traceData?.ok) ?? status === 'completed'
  const dispatch = normalizeDispatch(execution.dispatch) ?? readDispatchFromTrace(message)
  const outputSummary = normalizeOutputSummary(execution.outputSummary) ?? normalizeOutputSummary(readFirstTraceOutput(message))
  const diagnostic = normalizeDiagnostic(execution.diagnostic) ?? normalizeDiagnostic(readFirstTraceDiagnostic(message))
  const executionId = readString(execution.id)
  const modelVisibleResult = parseRuntimeCapabilityModelVisibleResult(execution.modelVisibleResult)
  const providerToolCallRef = normalizeProviderToolCallReference(execution.providerToolCallRef)
  const orderAnchor = normalizeOrderAnchor(execution.orderAnchor)

  return {
    id: buildRuntimeCapabilityItemId({
      executionId,
      traceId,
      messageId: message.id,
      capabilityId,
      timestamp,
    }),
    traceId,
    capabilityId,
    capabilityName,
    capabilityKind: readString(execution.capabilityKind) ?? readString(traceData?.capabilityKind),
    status,
    ok,
    durationMs: readFiniteNumber(execution.durationMs) ?? readDurationFromTrace(message),
    dispatch,
    outputSummary,
    ...(modelVisibleResult ? { modelVisibleResult } : {}),
    ...(providerToolCallRef ? { providerToolCallRef } : {}),
    ...(orderAnchor ? { orderAnchor } : {}),
    diagnostic,
    timestamp,
  }
}

export function getRuntimeCapabilityChainItemFromSystemMessage(message: ChatMessage): RuntimeCapabilityChainItem | null {
  const cached = runtimeCapabilityChainItemCache.get(message)
  if (cached !== undefined) {
    return cached
  }
  const item = buildRuntimeCapabilityChainItemFromSystemMessage(message)
  runtimeCapabilityChainItemCache.set(message, item)
  return item
}

function hasRuntimeCapabilityTraceSignal(message: ChatMessage): boolean {
  return message.role === 'system'
    && (
      Boolean(message.meta?.runtimeCapabilityExecution)
      || message.content.includes('Runtime capability')
    )
}

export function isRuntimeCapabilityTraceMessage(message: ChatMessage): boolean {
  return message.role === 'system' && Boolean(getRuntimeCapabilityChainItemFromSystemMessage(message))
}

function readAttachedAssistantId(message: ChatMessage): string | undefined {
  return readString(normalizeRecord(message.meta?.runtimeCapabilityExecution)?.attachedToMessageId)
}

function isStandaloneRuntimeCapabilityCarrier(message: ChatMessage): boolean {
  return readString(
    normalizeRecord(message.meta?.runtimeCapabilityExecution)?.attachmentState,
  ) === 'standalone'
}

export function getRuntimeCapabilityChainItems(message: ChatMessage): RuntimeCapabilityChainItem[] {
  const chain = message.meta?.runtimeCapabilityChain
  if (!isRecord(chain) || !Array.isArray(chain.items)) {
    return []
  }

  return chain.items
    .filter((item): item is RuntimeCapabilityChainItem => {
      if (!isRecord(item)) return false
      return (
        typeof item.id === 'string'
        && typeof item.capabilityId === 'string'
        && typeof item.capabilityName === 'string'
        && typeof item.status === 'string'
        && typeof item.ok === 'boolean'
        && validateProviderToolCallReference(item.providerToolCallRef, {
          fieldPresent: Object.prototype.hasOwnProperty.call(item, 'providerToolCallRef'),
        }).status !== 'invalid'
      )
    })
    .map((item) => {
      const normalized: RuntimeCapabilityChainItem = {
        id: item.id,
        capabilityId: item.capabilityId,
        capabilityName: item.capabilityName,
        status: item.status,
        ok: item.ok,
      }
      const traceId = readString(item.traceId)
      const capabilityKind = readString(item.capabilityKind)
      const durationMs = readFiniteNumber(item.durationMs)
      const timestamp = readFiniteNumber(item.timestamp)
      const dispatch = normalizeDispatch(item.dispatch)
      const outputSummary = normalizeOutputSummary(item.outputSummary)
      const modelVisibleResult = parseRuntimeCapabilityModelVisibleResult(item.modelVisibleResult)
      const providerToolCallRef = normalizeProviderToolCallReference(item.providerToolCallRef)
      const orderAnchor = normalizeOrderAnchor(item.orderAnchor)
      const diagnostic = normalizeDiagnostic(item.diagnostic)

      if (traceId) normalized.traceId = traceId
      if (capabilityKind) normalized.capabilityKind = capabilityKind
      if (durationMs !== undefined) normalized.durationMs = durationMs
      if (timestamp !== undefined) normalized.timestamp = timestamp
      if (dispatch) normalized.dispatch = dispatch
      if (outputSummary) normalized.outputSummary = outputSummary
      if (modelVisibleResult) normalized.modelVisibleResult = modelVisibleResult
      if (providerToolCallRef) normalized.providerToolCallRef = providerToolCallRef
      if (orderAnchor) normalized.orderAnchor = orderAnchor
      if (diagnostic) normalized.diagnostic = diagnostic
      return normalized
    })
}

export function mergeRuntimeCapabilityChainItems(
  meta: Record<string, unknown> | undefined,
  additions: RuntimeCapabilityChainItem[],
): Record<string, unknown> {
  const currentItems = getRuntimeCapabilityChainItems({
    id: '',
    role: 'assistant',
    content: '',
    timestamp: 0,
    meta,
  })
  const merged = [...currentItems]
  let changed = false

  for (const item of additions) {
    const existingIndex = merged.findIndex((current) => {
      if (item.traceId && current.traceId === item.traceId) return true
      return current.id === item.id
    })
    if (existingIndex >= 0) {
      merged[existingIndex] = {
        ...merged[existingIndex],
        ...Object.fromEntries(
          Object.entries(item).filter(([, value]) => value !== undefined),
        ),
      } as RuntimeCapabilityChainItem
      changed = true
      continue
    }
    merged.push(item)
    changed = true
  }

  if (!changed) {
    return meta ?? {}
  }

  merged.sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
  const currentChain = isRecord(meta?.runtimeCapabilityChain) ? meta.runtimeCapabilityChain : {}

  return {
    ...(meta ?? {}),
    runtimeCapabilityChain: {
      ...currentChain,
      items: merged,
    },
  }
}

function appendRuntimeCapabilityAddition(
  additionsByAssistant: Map<string, RuntimeCapabilityChainItem[]>,
  assistantId: string,
  item: RuntimeCapabilityChainItem,
) {
  const current = additionsByAssistant.get(assistantId) ?? []
  current.push(item)
  additionsByAssistant.set(assistantId, current)
}

function compareAnchoredRuntimeItems(
  left: RuntimeCapabilityChainItem,
  right: RuntimeCapabilityChainItem,
) {
  const leftAnchor = left.orderAnchor!
  const rightAnchor = right.orderAnchor!
  return leftAnchor.segmentIndex - rightAnchor.segmentIndex
    || (leftAnchor.textOffset ?? -1) - (rightAnchor.textOffset ?? -1)
    || leftAnchor.ordinal - rightAnchor.ordinal
    || (left.timestamp ?? 0) - (right.timestamp ?? 0)
    || left.id.localeCompare(right.id)
}

function runtimeSegmentsForItems(items: readonly RuntimeCapabilityChainItem[]) {
  return items.map((item) => ({
    type: 'runtime-capability' as const,
    itemId: item.id,
  }))
}

function mergeRuntimeCapabilitySegments(
  segments: ChatMessage['segments'],
  additions: readonly RuntimeCapabilityChainItem[],
  fallbackContent: string,
): ChatMessage['segments'] {
  const current = segments ?? (fallbackContent
    ? [{ type: 'text' as const, content: fallbackContent }]
    : [])
  const currentRuntimeIds = new Set(current.flatMap((segment) => (
    segment.type === 'runtime-capability' ? [segment.itemId] : []
  )))
  const missing = additions.filter((item) => !currentRuntimeIds.has(item.id))
  if (missing.length === 0) return segments

  const anchored = missing.filter((item) => Boolean(item.orderAnchor))
    .sort(compareAnchoredRuntimeItems)
  const legacy = missing.filter((item) => !item.orderAnchor)
  const boundaryByIndex = new Map<number, RuntimeCapabilityChainItem[]>()
  const textByIndex = new Map<number, RuntimeCapabilityChainItem[]>()
  for (const item of anchored) {
    const anchor = item.orderAnchor!
    const target = anchor.textOffset === undefined ? boundaryByIndex : textByIndex
    const items = target.get(anchor.segmentIndex) ?? []
    items.push(item)
    target.set(anchor.segmentIndex, items)
  }

  const output: NonNullable<ChatMessage['segments']> = []
  const placedIds = new Set<string>()
  let providerSegmentIndex = 0
  for (const segment of current) {
    if (segment.type === 'runtime-capability') {
      output.push(segment)
      continue
    }
    const boundaryItems = boundaryByIndex.get(providerSegmentIndex) ?? []
    output.push(...runtimeSegmentsForItems(boundaryItems))
    boundaryItems.forEach((item) => placedIds.add(item.id))

    const textItems = textByIndex.get(providerSegmentIndex) ?? []
    const usableTextItems = segment.type === 'text'
      ? textItems.filter((item) => item.orderAnchor!.textOffset! <= segment.content.length)
      : []
    if (segment.type !== 'text' || usableTextItems.length === 0) {
      output.push(segment)
    } else {
      let cursor = 0
      for (const item of usableTextItems) {
        const textOffset = item.orderAnchor!.textOffset!
        if (textOffset < cursor || textOffset > segment.content.length) continue
        if (textOffset > cursor) {
          output.push({ type: 'text', content: segment.content.slice(cursor, textOffset) })
        }
        output.push(...runtimeSegmentsForItems([item]))
        placedIds.add(item.id)
        cursor = textOffset
      }
      if (cursor < segment.content.length) {
        output.push({ type: 'text', content: segment.content.slice(cursor) })
      }
    }
    providerSegmentIndex += 1
  }
  const trailingItems = boundaryByIndex.get(providerSegmentIndex) ?? []
  output.push(...runtimeSegmentsForItems(trailingItems))
  trailingItems.forEach((item) => placedIds.add(item.id))
  output.push(...runtimeSegmentsForItems([
    ...anchored.filter((item) => !placedIds.has(item.id)),
    ...legacy,
  ]))
  return output
}

function hydrateRuntimeCapabilityAssistantMessage(
  message: ChatMessage,
  additions: RuntimeCapabilityChainItem[] | undefined,
): ChatMessage {
  if (!additions?.length) {
    return message
  }

  const nextMeta = mergeRuntimeCapabilityChainItems(message.meta, additions)
  const nextSegments = mergeRuntimeCapabilitySegments(
    message.segments,
    additions,
    message.content,
  )
  if (nextMeta === (message.meta ?? {}) && nextSegments === message.segments) {
    return message
  }
  return {
    ...message,
    meta: nextMeta,
    ...(nextSegments ? { segments: nextSegments } : {}),
  }
}

/** Read carrier attribution without hydrating message bodies. Missing explicit targets
 * retain their own map key, so consumers cannot re-parent them to a visible reply. */
export function collectRuntimeCapabilitySystemAttachments(messages: readonly ChatMessage[]): Map<string, RuntimeCapabilityChainItem[]> {
  const additionsByAssistant = new Map<string, RuntimeCapabilityChainItem[]>()
  const pendingLeadingItems: RuntimeCapabilityChainItem[] = []
  let latestAssistantId: string | null = null

  for (const message of messages) {
    if (message.role === 'assistant') {
      if (!latestAssistantId && pendingLeadingItems.length > 0) {
        for (const item of pendingLeadingItems) {
          appendRuntimeCapabilityAddition(additionsByAssistant, message.id, item)
        }
        pendingLeadingItems.length = 0
      }
      latestAssistantId = message.id
      continue
    }

    if (!hasRuntimeCapabilityTraceSignal(message)) {
      continue
    }

    const item = getRuntimeCapabilityChainItemFromSystemMessage(message)
    if (!item) {
      continue
    }

    const attachedAssistantId = readAttachedAssistantId(message)
    if (!attachedAssistantId && isStandaloneRuntimeCapabilityCarrier(message)) continue
    const targetAssistantId = attachedAssistantId ?? latestAssistantId
    if (!targetAssistantId) {
      pendingLeadingItems.push(item)
      continue
    }

    appendRuntimeCapabilityAddition(additionsByAssistant, targetAssistantId, item)
  }
  return additionsByAssistant
}

function buildRuntimeCapabilityHydrationSnapshot(messages: readonly ChatMessage[]): RuntimeCapabilityHydrationSnapshot {
  const assistantIndexes = new Map<string, number>()
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === 'assistant') assistantIndexes.set(messages[index].id, index)
  }
  const additionsByAssistant = collectRuntimeCapabilitySystemAttachments(messages)
  const danglingAttachedAssistantIds = new Set<string>()
  for (const assistantId of additionsByAssistant.keys()) {
    if (assistantIndexes.has(assistantId)) continue
    danglingAttachedAssistantIds.add(assistantId)
    additionsByAssistant.delete(assistantId)
  }

  if (additionsByAssistant.size === 0) {
    return {
      input: messages,
      output: messages as ChatMessage[],
      additionsByAssistant,
      assistantCount: assistantIndexes.size,
      danglingAttachedAssistantIds,
    }
  }

  let nextMessages: ChatMessage[] | null = null
  for (const [assistantId, additions] of additionsByAssistant) {
    const index = assistantIndexes.get(assistantId)
    if (index === undefined) {
      continue
    }

    const message = (nextMessages ?? messages)[index]
    const nextMessage = hydrateRuntimeCapabilityAssistantMessage(message, additions)
    if (nextMessage === message) {
      continue
    }

    if (nextMessages === null) {
      nextMessages = [...messages]
    }
    nextMessages[index] = nextMessage
  }

  return {
    input: messages,
    output: nextMessages ?? (messages as ChatMessage[]),
    additionsByAssistant,
    assistantCount: assistantIndexes.size,
    danglingAttachedAssistantIds,
  }
}

function cacheRuntimeCapabilityHydrationSnapshot(snapshot: RuntimeCapabilityHydrationSnapshot) {
  hydratedRuntimeCapabilityChainsCache.set(snapshot.input, snapshot)
  recentRuntimeCapabilityHydrationSnapshots.unshift(new WeakRef(snapshot))
  if (recentRuntimeCapabilityHydrationSnapshots.length > MAX_RECENT_RUNTIME_CAPABILITY_SNAPSHOTS) {
    recentRuntimeCapabilityHydrationSnapshots.length = MAX_RECENT_RUNTIME_CAPABILITY_SNAPSHOTS
  }
  return snapshot.output
}

function tryHydrateRuntimeCapabilityTailUpdate(
  messages: readonly ChatMessage[],
  previous: RuntimeCapabilityHydrationSnapshot,
): RuntimeCapabilityHydrationSnapshot | null {
  const lastIndex = messages.length - 1
  if (
    messages.length === 0
    || previous.input.length !== messages.length
    || previous.input[lastIndex] === messages[lastIndex]
    || previous.input[lastIndex]?.role !== messages[lastIndex]?.role
    || previous.input[lastIndex]?.id !== messages[lastIndex]?.id
    || (lastIndex > 0 && previous.input[lastIndex - 1] !== messages[lastIndex - 1])
    || (lastIndex > 1 && previous.input[0] !== messages[0])
  ) {
    return null
  }

  if (hasRuntimeCapabilityTraceSignal(previous.input[lastIndex]) || hasRuntimeCapabilityTraceSignal(messages[lastIndex])) {
    return null
  }

  if (unchangedMessagePrefix(previous.input, messages) < lastIndex
    && previous.input.some((item, index) => index < lastIndex && item !== messages[index])) return null
  const message = messages[lastIndex]
  const last = message.role === 'assistant'
    ? hydrateRuntimeCapabilityAssistantMessage(message, previous.additionsByAssistant.get(message.id))
    : message
  let output = messages as ChatMessage[]
  if (previous.input !== previous.output || last !== message) {
    const edit = beginMessageArrayUpdate(previous.output)
    edit.replace(lastIndex, last)
    output = edit.finish()
  }
  return {
    input: messages,
    output,
    additionsByAssistant: previous.additionsByAssistant,
    assistantCount: previous.assistantCount,
    danglingAttachedAssistantIds: previous.danglingAttachedAssistantIds,
  }
}

function tryHydrateRuntimeCapabilityAppend(
  messages: readonly ChatMessage[],
  previous: RuntimeCapabilityHydrationSnapshot,
): RuntimeCapabilityHydrationSnapshot | null {
  if (
    previous.assistantCount === 0
    || previous.input.length >= messages.length
    || previous.input.length === 0
    || previous.input[0] !== messages[0]
    || previous.input[previous.input.length - 1] !== messages[previous.input.length - 1]
  ) {
    return null
  }

  if (unchangedMessagePrefix(previous.input, messages) < previous.input.length
    && previous.input.some((item, index) => item !== messages[index])) return null
  const appended = messages.slice(previous.input.length)
  if (appended.some(hasRuntimeCapabilityTraceSignal)) {
    return null
  }
  if (appended.some((message) => (
    message.role === 'assistant'
    && previous.danglingAttachedAssistantIds.has(message.id)
  ))) {
    return null
  }

  return {
    input: messages,
    output: previous.input === previous.output ? messages as ChatMessage[] : appendChatMessages(previous.output, appended),
    additionsByAssistant: previous.additionsByAssistant,
    assistantCount: previous.assistantCount + appended.filter((message) => message.role === 'assistant').length,
    danglingAttachedAssistantIds: previous.danglingAttachedAssistantIds,
  }
}

export function hydrateRuntimeCapabilityChains(messages: readonly ChatMessage[]): ChatMessage[] {
  if (messages.length === 0) {
    return messages as ChatMessage[]
  }

  const cached = hydratedRuntimeCapabilityChainsCache.get(messages)
  if (cached) {
    return cached.output
  }

  for (let i = 0; i < recentRuntimeCapabilityHydrationSnapshots.length; i += 1) {
    const previous = recentRuntimeCapabilityHydrationSnapshots[i].deref()
    if (!previous) continue
    const incrementalSnapshot = tryHydrateRuntimeCapabilityTailUpdate(messages, previous)
      ?? tryHydrateRuntimeCapabilityAppend(messages, previous)
    if (incrementalSnapshot) {
      recentRuntimeCapabilityHydrationSnapshots.splice(i, 1)
      return cacheRuntimeCapabilityHydrationSnapshot(incrementalSnapshot)
    }
  }

  return cacheRuntimeCapabilityHydrationSnapshot(buildRuntimeCapabilityHydrationSnapshot(messages))
}
