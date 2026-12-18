// SPDX-License-Identifier: MPL-2.0
export const RUNTIME_VERIFICATION_POLICY_METADATA_KEY = 'runtimeVerificationPolicy' as const
export const RUNTIME_VERIFICATION_POLICY_SCHEMA_VERSION = 1

export type RuntimeQualityGateStatus = 'planned' | 'running' | 'passed' | 'failed' | 'blocked' | 'skipped'
export type RuntimeVerificationPolicyStatus = 'none' | 'pending' | 'running' | 'passed' | 'failed' | 'blocked'
export type RuntimeQualityGateCheckKind = 'diff_check' | 'typecheck' | 'test' | 'build' | 'lint' | 'manual'

export interface RuntimeQualityGateEvidenceRef {
  kind: string
  id?: string
  label?: string
  status?: string
  at?: string
  command?: string
  path?: string
}

export interface RuntimeQualityGateCheck {
  id: string
  kind: RuntimeQualityGateCheckKind
  title: string
  status: RuntimeQualityGateStatus
  required: boolean
  createdAt: string
  updatedAt: string
  command?: string
  files?: string[]
  reason?: string
  completedAt?: string
  evidenceRefs?: RuntimeQualityGateEvidenceRef[]
}

export interface RuntimeVerificationPolicy {
  schemaVersion: 1
  policyId: string
  status: RuntimeVerificationPolicyStatus
  createdAt: string
  updatedAt: string
  sessionId?: string
  source?: string
  taskType?: string
  touchedFiles: string[]
  checks: RuntimeQualityGateCheck[]
}

export interface RuntimeVerificationPolicySummary {
  status: RuntimeVerificationPolicyStatus
  total: number
  required: number
  passed: number
  failed: number
  blocked: number
  running: number
  pending: number
  nextCheckTitle?: string
}

export type RuntimeVerificationCommandTemplateId =
  | 'verify_git_diff_check'
  | 'verify_typecheck'
  | 'verify_focused_test'
  | 'verify_lint'
  | 'verify_build'

export interface RuntimeQualityGateToolResultHandoffCheck {
  checkRef?: string
  kind: RuntimeQualityGateCheckKind
  title: string
  status: RuntimeQualityGateStatus
  required: boolean
  toolName?: 'run_command'
  executionStatus: 'available' | 'manual'
}

export type RuntimeQualityGateToolResultHandoff = Omit<RuntimeVerificationPolicySummary, 'nextCheckTitle'> & {
  schemaVersion: '2026-06-12.runtime-quality-gate-handoff.v1'
  pendingRequired: boolean
  nextChecks: RuntimeQualityGateToolResultHandoffCheck[]
  modelInstruction: string
}

export interface RuntimeQualityGateToolResultEvent {
  toolName: string
  ok: boolean
  status?: string
  command?: string
  verificationTemplateId?: string
  verificationParams?: Record<string, unknown>
  checkRef?: string
  path?: string
  toolCallId?: string
  capabilityId?: string
  label?: string
  at?: string
}

const CHECK_STATUSES = new Set<RuntimeQualityGateStatus>([
  'planned',
  'running',
  'passed',
  'failed',
  'blocked',
  'skipped',
])
const CHECK_REF_PATTERN = /^quality_(?:diff_check|typecheck|test|build|lint|manual)_[a-z0-9]+$/

function nowIso() {
  return new Date().toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeIsoString(value: unknown, fallback: string) {
  const text = readString(value)
  if (!text) {
    return fallback
  }
  const timestamp = Date.parse(text)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : fallback
}

function hashText(value: string) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function normalizePath(value: unknown): string | undefined {
  const text = readString(value)
  if (!text) {
    return undefined
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)
    || text.startsWith('/')
    || text.startsWith('//')
    || text.startsWith('\\\\')
    || text.startsWith('./')
    || text.startsWith('.\\')
    || text.startsWith('../')
    || text.startsWith('..\\')
  ) {
    return undefined
  }
  const normalized = text.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (
    normalized.includes(':')
    || normalized.startsWith('.hongbaoshu/')
    || normalized === '.hongbaoshu'
    || normalized.includes('runtime-command-log')
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return undefined
  }
  return normalized
}

function normalizeCommand(value: unknown): string | undefined {
  const text = readString(value)
  return text ? text.replace(/\s+/g, ' ').trim() : undefined
}

function normalizeVerificationTemplateId(value: unknown): RuntimeVerificationCommandTemplateId | undefined {
  return typeof value === 'string' && (
    value === 'verify_git_diff_check'
    || value === 'verify_typecheck'
    || value === 'verify_focused_test'
    || value === 'verify_lint'
    || value === 'verify_build'
  )
    ? value
    : undefined
}

function normalizeCheckRef(value: unknown): string | undefined {
  const text = readString(value)
  return text && CHECK_REF_PATTERN.test(text) ? text : undefined
}

function uniqueStrings(values: Array<string | undefined>) {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

function checkId(kind: RuntimeQualityGateCheckKind, key: string) {
  return `quality_${kind}_${hashText(key)}`
}

function normalizeCheckStatus(value: unknown, fallback: RuntimeQualityGateStatus = 'planned'): RuntimeQualityGateStatus {
  return typeof value === 'string' && CHECK_STATUSES.has(value as RuntimeQualityGateStatus)
    ? value as RuntimeQualityGateStatus
    : fallback
}

function normalizeEvidenceRef(value: unknown, fallbackAt: string): RuntimeQualityGateEvidenceRef | null {
  if (!isRecord(value)) {
    return null
  }
  const kind = readString(value.kind) ?? 'tool'
  return {
    kind,
    ...(readString(value.id) ? { id: readString(value.id) } : {}),
    ...(readString(value.label) ? { label: readString(value.label) } : {}),
    ...(readString(value.status) ? { status: readString(value.status) } : {}),
    ...(readString(value.command) ? { command: normalizeCommand(value.command) } : {}),
    ...(normalizePath(value.path) ? { path: normalizePath(value.path) } : {}),
    at: normalizeIsoString(value.at, fallbackAt),
  }
}

function normalizeEvidenceRefs(value: unknown, fallbackAt: string) {
  if (!Array.isArray(value)) {
    return undefined
  }
  const refs = value
    .map((item) => normalizeEvidenceRef(item, fallbackAt))
    .filter((item): item is RuntimeQualityGateEvidenceRef => Boolean(item))
  return refs.length ? refs.slice(-20) : undefined
}

function evidenceKey(ref: RuntimeQualityGateEvidenceRef) {
  return [
    ref.kind,
    ref.id ?? '',
    ref.label ?? '',
    ref.command ?? '',
    ref.path ?? '',
    ref.status ?? '',
  ].join(':')
}

function mergeEvidenceRefs(
  current: RuntimeQualityGateEvidenceRef[] | undefined,
  incoming: RuntimeQualityGateEvidenceRef[] | undefined,
) {
  if (!current?.length && !incoming?.length) {
    return undefined
  }
  const refs: RuntimeQualityGateEvidenceRef[] = []
  const seen = new Set<string>()
  for (const ref of [...(current ?? []), ...(incoming ?? [])]) {
    const key = evidenceKey(ref)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    refs.push(ref)
  }
  return refs.slice(-20)
}

function normalizeCheck(value: unknown, now: string): RuntimeQualityGateCheck | null {
  if (!isRecord(value)) {
    return null
  }
  const kind = readString(value.kind) as RuntimeQualityGateCheckKind | undefined
  if (!kind || !['diff_check', 'typecheck', 'test', 'build', 'lint', 'manual'].includes(kind)) {
    return null
  }
  const title = readString(value.title)
  if (!title) {
    return null
  }
  const command = normalizeCommand(value.command)
  const files = Array.isArray(value.files)
    ? uniqueStrings(value.files.map(normalizePath))
    : undefined
  const status = normalizeCheckStatus(value.status)
  return {
    id: readString(value.id) ?? checkId(kind, command ?? title),
    kind,
    title,
    status,
    required: value.required !== false,
    createdAt: normalizeIsoString(value.createdAt, now),
    updatedAt: normalizeIsoString(value.updatedAt, now),
    ...(command ? { command } : {}),
    ...(files?.length ? { files } : {}),
    ...(readString(value.reason) ? { reason: readString(value.reason) } : {}),
    ...(status === 'passed' || status === 'failed' || status === 'blocked' || status === 'skipped'
      ? { completedAt: normalizeIsoString(value.completedAt, now) }
      : {}),
    ...(normalizeEvidenceRefs(value.evidenceRefs, now)?.length
      ? { evidenceRefs: normalizeEvidenceRefs(value.evidenceRefs, now) }
      : {}),
  }
}

function isCodeFile(file: string) {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(file)
}

function isUiFile(file: string) {
  return /\.(?:tsx|css|scss|sass)$/.test(file)
    && /^(?:src\/components|src\/views)\//.test(file)
}

function isPackageOrConfigFile(file: string) {
  return /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|vite\.config\.|vitest\.config\.|tsconfig\.json|electron-builder\.)/.test(file)
    || /^(?:apps|packages)\/[^/]+\/(?:package\.json|package-lock\.json|pnpm-lock\.yaml|vite\.config\.|vitest\.config\.|tsconfig\.json)/.test(file)
}

function packageScopeRoot(file: string) {
  const match = file.match(/^(apps|packages)\/([^/]+)\//)
  return match ? `${match[1]}/${match[2]}` : ''
}

function commandForScope(scopeRoot: string, script: string) {
  return scopeRoot ? `npm --prefix ${scopeRoot} run ${script}` : `npm run ${script}`
}

function taskTypeIncludes(taskType: string | undefined, pattern: RegExp) {
  return pattern.test((taskType ?? '').toLowerCase())
}

function testCandidateForFile(file: string) {
  if (/\.test\.(?:ts|tsx|js|jsx)$/.test(file) || /\.spec\.(?:ts|tsx|js|jsx)$/.test(file)) {
    return file
  }
  const match = file.match(/^(.*)\/([^/]+)\.(ts|tsx|js|jsx)$/)
  if (!match) {
    return undefined
  }
  const directory = match[1]
  const basename = match[2]
  const extension = match[3]
  return `${directory}/__tests__/${basename}.test.${extension}`
}

function makeCheck(input: {
  kind: RuntimeQualityGateCheckKind
  title: string
  command?: string
  files?: string[]
  required?: boolean
  reason?: string
  now: string
}): RuntimeQualityGateCheck {
  return {
    id: checkId(input.kind, input.command ?? input.title),
    kind: input.kind,
    title: input.title,
    status: 'planned',
    required: input.required !== false,
    createdAt: input.now,
    updatedAt: input.now,
    ...(input.command ? { command: input.command } : {}),
    ...(input.files?.length ? { files: input.files } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  }
}

function buildDefaultChecks(input: {
  touchedFiles: string[]
  taskType?: string
  now: string
  fileExists?: (path: string) => boolean
}) {
  const checks: RuntimeQualityGateCheck[] = []
  if (input.touchedFiles.length === 0) {
    return checks
  }
  checks.push(makeCheck({
    kind: 'diff_check',
    title: 'Check diff whitespace',
    command: 'git diff --check',
    files: input.touchedFiles,
    now: input.now,
  }))

  const codeFiles = input.touchedFiles.filter(isCodeFile)
  const packageRoots = uniqueStrings(input.touchedFiles.map(packageScopeRoot))
  const scopeRoots = packageRoots.length > 0 ? packageRoots : ['']
  if (codeFiles.length > 0 || input.touchedFiles.some(isPackageOrConfigFile)) {
    checks.push(makeCheck({
      kind: 'typecheck',
      title: 'Typecheck workspace',
      command: 'npx tsc --noEmit',
      files: codeFiles.length ? codeFiles : input.touchedFiles,
      now: input.now,
    }))
  }

  if (
    input.touchedFiles.some(isPackageOrConfigFile)
    || taskTypeIncludes(input.taskType, /\b(?:lint|quality|preflight)\b/)
  ) {
    for (const scopeRoot of scopeRoots) {
      checks.push(makeCheck({
        kind: 'lint',
        title: scopeRoot ? `Lint ${scopeRoot}` : 'Lint workspace',
        command: commandForScope(scopeRoot, 'lint'),
        files: scopeRoot ? input.touchedFiles.filter((file) => file.startsWith(`${scopeRoot}/`)) : input.touchedFiles,
        required: taskTypeIncludes(input.taskType, /\blint\b/),
        reason: 'Lint is selected when package/config files or lint-focused tasks change.',
        now: input.now,
      }))
    }
  }

  if (
    input.touchedFiles.some(isPackageOrConfigFile)
    || taskTypeIncludes(input.taskType, /\b(?:build|release|package|preflight)\b/)
  ) {
    for (const scopeRoot of scopeRoots) {
      checks.push(makeCheck({
        kind: 'build',
        title: scopeRoot ? `Build ${scopeRoot}` : 'Build workspace',
        command: commandForScope(scopeRoot, 'build'),
        files: scopeRoot ? input.touchedFiles.filter((file) => file.startsWith(`${scopeRoot}/`)) : input.touchedFiles,
        required: taskTypeIncludes(input.taskType, /\b(?:build|release|package)\b/),
        reason: 'Build is selected for package/config or release-sensitive changes.',
        now: input.now,
      }))
    }
  }

  const testCandidates = uniqueStrings(codeFiles.map(testCandidateForFile))
    .filter((candidate) => input.fileExists ? input.fileExists(candidate) : true)
  if (testCandidates.length > 0) {
    checks.push(makeCheck({
      kind: 'test',
      title: 'Run focused tests',
      command: `npm test -- ${testCandidates.join(' ')}`,
      files: testCandidates,
      now: input.now,
    }))
  }

  if (taskTypeIncludes(input.taskType, /\b(?:e2e|browser|visual|ui-smoke)\b/)) {
    checks.push(makeCheck({
      kind: 'test',
      title: 'Run e2e smoke tests',
      command: 'npm run test:e2e',
      files: input.touchedFiles.filter(isUiFile),
      required: false,
      reason: 'E2E is a non-blocking suggested gate for visual/browser-oriented tasks.',
      now: input.now,
    }))
  }

  if (input.touchedFiles.some(isUiFile)) {
    checks.push(makeCheck({
      kind: 'manual',
      title: 'Manual UI smoke check',
      files: input.touchedFiles.filter(isUiFile),
      required: true,
      reason: 'UI files changed; verify layout and interaction in the app.',
      now: input.now,
    }))
  }

  return checks
}

function mergeChecks(current: RuntimeQualityGateCheck[], generated: RuntimeQualityGateCheck[], now: string) {
  const byId = new Map(current.map((check) => [check.id, check]))
  const next: RuntimeQualityGateCheck[] = []
  for (const generatedCheck of generated) {
    const existing = byId.get(generatedCheck.id)
    if (!existing) {
      next.push(generatedCheck)
      continue
    }
    byId.delete(generatedCheck.id)
    next.push({
      ...generatedCheck,
      status: existing.status,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      ...(existing.completedAt ? { completedAt: existing.completedAt } : {}),
      ...(mergeEvidenceRefs(existing.evidenceRefs, generatedCheck.evidenceRefs)?.length
        ? { evidenceRefs: mergeEvidenceRefs(existing.evidenceRefs, generatedCheck.evidenceRefs) }
        : {}),
      ...(existing.reason ? { reason: existing.reason } : generatedCheck.reason ? { reason: generatedCheck.reason } : {}),
    })
  }
  for (const stale of byId.values()) {
    next.push({
      ...stale,
      updatedAt: stale.updatedAt ?? now,
    })
  }
  return next
}

export function summarizeRuntimeVerificationPolicy(policy: RuntimeVerificationPolicy | null): RuntimeVerificationPolicySummary | null {
  if (!policy || policy.checks.length === 0) {
    return null
  }
  const requiredChecks = policy.checks.filter((check) => check.required)
  const failed = requiredChecks.filter((check) => check.status === 'failed').length
  const blocked = requiredChecks.filter((check) => check.status === 'blocked').length
  const running = requiredChecks.filter((check) => check.status === 'running').length
  const passed = requiredChecks.filter((check) => check.status === 'passed' || check.status === 'skipped').length
  const pending = requiredChecks.filter((check) => check.status === 'planned').length
  const nextCheck = requiredChecks.find((check) => check.status === 'failed')
    ?? requiredChecks.find((check) => check.status === 'blocked')
    ?? requiredChecks.find((check) => check.status === 'running')
    ?? requiredChecks.find((check) => check.status === 'planned')
  return {
    status: policy.status,
    total: policy.checks.length,
    required: requiredChecks.length,
    passed,
    failed,
    blocked,
    running,
    pending,
    ...(nextCheck ? { nextCheckTitle: nextCheck.title } : {}),
  }
}

function verificationToolForCheckKind(
  kind: RuntimeQualityGateCheckKind,
): Pick<RuntimeQualityGateToolResultHandoffCheck, 'toolName' | 'executionStatus'> {
  return kind === 'manual'
    ? { executionStatus: 'manual' }
    : { toolName: 'run_command', executionStatus: 'available' }
}

function safeHandoffTitleForCheckKind(kind: RuntimeQualityGateCheckKind) {
  switch (kind) {
    case 'diff_check':
      return 'Check diff whitespace'
    case 'typecheck':
      return 'Typecheck workspace'
    case 'test':
      return 'Run focused tests'
    case 'lint':
      return 'Lint workspace'
    case 'build':
      return 'Build workspace'
    case 'manual':
      return 'Manual verification'
  }
}

export function projectRuntimeVerificationPolicyHandoffForToolResult(
  policy: RuntimeVerificationPolicy | null,
): RuntimeQualityGateToolResultHandoff | null {
  const counts = summarizeRuntimeVerificationPolicy(policy)
  if (!policy || !counts) {
    return null
  }
  const nextChecks = policy.checks
    .filter((check) => check.required && check.status !== 'passed' && check.status !== 'skipped')
    .slice(0, 6)
    .map((check) => ({
      ...(normalizeCheckRef(check.id) ? { checkRef: normalizeCheckRef(check.id) } : {}),
      kind: check.kind,
      title: safeHandoffTitleForCheckKind(check.kind),
      status: check.status,
      required: check.required,
      ...verificationToolForCheckKind(check.kind),
    }))
  const runCommandAvailable = nextChecks.some((check) => check.toolName === 'run_command')
  const modelInstruction = (() => {
    switch (counts.status) {
      case 'passed':
        return 'Required QualityGate checks are passed; it is safe to report verified status for the changed files.'
      case 'failed':
        return 'A required QualityGate check has failed. Do not claim fully verified status; report the verification failure.'
      case 'blocked':
        return 'A required QualityGate check is blocked. Do not claim fully verified status; report the blocked verification state.'
      case 'running':
        return 'A required QualityGate check is still running. Do not claim fully verified status until it completes.'
      case 'pending':
        return runCommandAvailable
          ? 'A write completed, but required QualityGate checks are still pending. Use run_command for an appropriate project verification without exposing stored policy command text, or report verification as unverified.'
          : 'A write completed, but required QualityGate checks are still pending. Report verification as unverified unless an appropriate check is completed.'
      case 'none':
        return 'No QualityGate checks are currently required for this write.'
    }
  })()
  const { nextCheckTitle: _nextCheckTitle, ...safeCounts } = counts
  void _nextCheckTitle
  return {
    schemaVersion: '2026-06-12.runtime-quality-gate-handoff.v1',
    ...safeCounts,
    pendingRequired: counts.pending > 0 || counts.running > 0 || counts.failed > 0 || counts.blocked > 0,
    nextChecks,
    modelInstruction,
  }
}

function computePolicyStatus(checks: RuntimeQualityGateCheck[]): RuntimeVerificationPolicyStatus {
  if (checks.length === 0) {
    return 'none'
  }
  const requiredChecks = checks.filter((check) => check.required)
  if (requiredChecks.some((check) => check.status === 'failed')) {
    return 'failed'
  }
  if (requiredChecks.some((check) => check.status === 'blocked')) {
    return 'blocked'
  }
  if (requiredChecks.some((check) => check.status === 'running')) {
    return 'running'
  }
  if (requiredChecks.length > 0 && requiredChecks.every((check) => check.status === 'passed' || check.status === 'skipped')) {
    return 'passed'
  }
  return 'pending'
}

export function normalizeRuntimeVerificationPolicy(
  value: unknown,
  options: { sessionId?: string; now?: string } = {},
): RuntimeVerificationPolicy | null {
  if (!isRecord(value)) {
    return null
  }
  const now = options.now ?? nowIso()
  const touchedFiles = Array.isArray(value.touchedFiles)
    ? uniqueStrings(value.touchedFiles.map(normalizePath))
    : []
  const checks = Array.isArray(value.checks)
    ? value.checks.map((item) => normalizeCheck(item, now)).filter((item): item is RuntimeQualityGateCheck => Boolean(item))
    : []
  const policy: RuntimeVerificationPolicy = {
    schemaVersion: RUNTIME_VERIFICATION_POLICY_SCHEMA_VERSION,
    policyId: readString(value.policyId) ?? `quality_policy_${hashText(options.sessionId ?? now)}`,
    status: computePolicyStatus(checks),
    createdAt: normalizeIsoString(value.createdAt, now),
    updatedAt: normalizeIsoString(value.updatedAt, now),
    ...(readString(value.sessionId) ? { sessionId: readString(value.sessionId) } : options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(readString(value.source) ? { source: readString(value.source) } : {}),
    ...(readString(value.taskType) ? { taskType: readString(value.taskType) } : {}),
    touchedFiles,
    checks,
  }
  return policy
}

export function deriveRuntimeVerificationPolicyFromSessionMetadata(metadata: unknown): RuntimeVerificationPolicy | null {
  if (!isRecord(metadata)) {
    return null
  }
  return normalizeRuntimeVerificationPolicy(metadata[RUNTIME_VERIFICATION_POLICY_METADATA_KEY])
}

export function deriveRuntimeVerificationPolicy(
  input: {
    touchedFiles?: unknown
    taskType?: unknown
    source?: unknown
  },
  current: RuntimeVerificationPolicy | null,
  options: {
    sessionId?: string
    now?: string
    fileExists?: (path: string) => boolean
  } = {},
): RuntimeVerificationPolicy {
  const now = options.now ?? nowIso()
  const incomingFiles = Array.isArray(input.touchedFiles)
    ? uniqueStrings(input.touchedFiles.map(normalizePath))
    : []
  const touchedFiles = uniqueStrings([...(current?.touchedFiles ?? []), ...incomingFiles])
  const taskType = readString(input.taskType) ?? current?.taskType
  const generatedChecks = buildDefaultChecks({
    touchedFiles,
    ...(taskType ? { taskType } : {}),
    now,
    fileExists: options.fileExists,
  })
  const checks = mergeChecks(current?.checks ?? [], generatedChecks, now)
  return {
    schemaVersion: RUNTIME_VERIFICATION_POLICY_SCHEMA_VERSION,
    policyId: current?.policyId ?? `quality_policy_${hashText(options.sessionId ?? now)}`,
    status: computePolicyStatus(checks),
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
    ...(options.sessionId ? { sessionId: options.sessionId } : current?.sessionId ? { sessionId: current.sessionId } : {}),
    ...(readString(input.source) ? { source: readString(input.source) } : current?.source ? { source: current.source } : {}),
    ...(taskType ? { taskType } : {}),
    touchedFiles,
    checks,
  }
}

function commandMatchesCheck(command: string, check: RuntimeQualityGateCheck) {
  const checkCommand = normalizeCommand(check.command)
  if (checkCommand && command === checkCommand) {
    return true
  }
  if (check.kind === 'diff_check') {
    return /\bgit\s+diff\s+--check\b/.test(command)
  }
  if (check.kind === 'typecheck') {
    return /\btsc\b/.test(command) && /--noEmit\b/.test(command)
  }
  if (check.kind === 'test') {
    return /\b(?:vitest|npm\s+test|npm(?:\s+--prefix\s+\S+)?\s+run\s+test(?::\S+)?)\b/.test(command)
  }
  if (check.kind === 'build') {
    return /\bnpm(?:\s+--prefix\s+\S+)?\s+run\s+build\b/.test(command)
  }
  if (check.kind === 'lint') {
    return /\b(?:eslint|npm(?:\s+--prefix\s+\S+)?\s+run\s+lint)\b/.test(command)
  }
  return false
}

function templateMatchesCheck(templateId: RuntimeVerificationCommandTemplateId, check: RuntimeQualityGateCheck) {
  switch (templateId) {
    case 'verify_git_diff_check':
      return check.kind === 'diff_check'
    case 'verify_typecheck':
      return check.kind === 'typecheck'
    case 'verify_focused_test':
      return check.kind === 'test'
    case 'verify_lint':
      return check.kind === 'lint'
    case 'verify_build':
      return check.kind === 'build'
  }
}

function templateParamsMatchExactCheck(
  templateId: RuntimeVerificationCommandTemplateId,
  params: Record<string, unknown> | undefined,
  check: RuntimeQualityGateCheck,
) {
  if (!templateMatchesCheck(templateId, check)) {
    return false
  }
  if (templateId !== 'verify_focused_test') {
    return true
  }
  const testFiles = normalizePathList(params?.testFiles)
  const checkFiles = normalizePathList(check.files)
  return testFiles.length > 0
    && checkFiles.length > 0
    && sameStringSet(testFiles, checkFiles)
}

function normalizePathList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }
  return uniqueStrings(value.map(normalizePath))
}

function sameStringSet(left: string[], right: string[]) {
  if (left.length !== right.length) {
    return false
  }
  const rightSet = new Set(right)
  return left.every((item) => rightSet.has(item))
}

function qualityGateStatusForToolResult(event: RuntimeQualityGateToolResultEvent): RuntimeQualityGateStatus {
  if (event.ok) {
    return 'passed'
  }
  if (
    event.status === 'blocked'
    || event.status === 'unavailable'
    || event.status === 'timeout'
  ) {
    return 'blocked'
  }
  return 'failed'
}

export function bindRuntimeVerificationPolicyToToolResult(
  policy: RuntimeVerificationPolicy | null,
  event: RuntimeQualityGateToolResultEvent,
  options: { now?: string } = {},
): RuntimeVerificationPolicy | null {
  if (!policy || policy.checks.length === 0) {
    return policy
  }
  const command = normalizeCommand(event.command)
  const verificationTemplateId = normalizeVerificationTemplateId(event.verificationTemplateId)
  const checkRef = normalizeCheckRef(event.checkRef)
  const verificationParams = isRecord(event.verificationParams) ? event.verificationParams : undefined
  if (!command && !verificationTemplateId && !checkRef) {
    return policy
  }
  const now = options.now ?? event.at ?? nowIso()
  let changed = false
  const nextStatus = qualityGateStatusForToolResult(event)
  const evidenceRef: RuntimeQualityGateEvidenceRef = {
    kind: 'tool',
    id: event.toolCallId ?? event.capabilityId ?? event.toolName,
    label: event.label ?? event.toolName,
    status: nextStatus,
    at: now,
    ...(command ? { command } : {}),
    ...(normalizePath(event.path) ? { path: normalizePath(event.path) } : {}),
  }
  const nextChecks = policy.checks.map((check) => {
    const matches = checkRef
      ? check.id === checkRef
        && (
          verificationTemplateId
            ? templateParamsMatchExactCheck(verificationTemplateId, verificationParams, check)
            : command
              ? commandMatchesCheck(command, check)
              : false
        )
      : (verificationTemplateId ? templateMatchesCheck(verificationTemplateId, check) : false)
        || (command ? commandMatchesCheck(command, check) : false)
    if (!matches) {
      return check
    }
    changed = true
    return {
      ...check,
      status: nextStatus,
      updatedAt: now,
      completedAt: now,
      evidenceRefs: mergeEvidenceRefs(check.evidenceRefs, [evidenceRef]),
    }
  })
  if (!changed) {
    return policy
  }
  return {
    ...policy,
    status: computePolicyStatus(nextChecks),
    updatedAt: now,
    checks: nextChecks,
  }
}

export function formatRuntimeVerificationPolicyShortLine(policy: RuntimeVerificationPolicy | null) {
  const summary = summarizeRuntimeVerificationPolicy(policy)
  if (!summary) {
    return null
  }
  const suffix = summary.failed > 0
    ? ` | ${summary.failed} failed`
    : summary.blocked > 0
      ? ` | ${summary.blocked} blocked`
      : summary.nextCheckTitle
        ? ` | Next ${summary.nextCheckTitle}`
        : ''
  return `Quality ${summary.passed}/${summary.required}${suffix}`
}
