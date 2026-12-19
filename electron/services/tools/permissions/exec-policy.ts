// SPDX-License-Identifier: MPL-2.0
import type { ShellCommandInput } from '@shared/commands/shellCommandContract'
import {
  hbsGranularApprovalFlowEnabled,
  type HbsGranularApprovalPolicy,
} from '@shared/permissions/granularApprovalPolicy'
import { createHbsToolInvocationDigest } from './baseline-tool-execution-grant'
import { analyzeHbsBashAst } from './bash-ast-parser'
import {
  dangerousCommandMatch,
  dangerousPowerShellWordsMatch,
} from './dangerous-command'
import {
  normalizeHbsExecPolicyHostExecutables,
  resolveHbsExecPolicyHostExecutableCommand,
  type HbsExecPolicyHostExecutables,
} from './exec-policy-host-executables'
import { tryParseHbsPowerShellAstCommands } from './powershell-ast-parser'
import type { HbsTurnPermissionState } from './turn-permission-state'
import { isIssuedHbsTurnPermissionState } from './turn-permission-state'

const execPolicyEvaluationBrand: unique symbol = Symbol('hbs-exec-policy-evaluation')
const issuedEvaluations = new WeakSet<object>()
const execPolicyReceiptBrand: unique symbol = Symbol('hbs-exec-policy-receipt')
const issuedReceipts = new WeakSet<object>()
const consumedReceipts = new WeakSet<object>()

export type HbsExecPolicyDecision = 'allow' | 'prompt' | 'forbidden'

export interface HbsExecPolicyEvaluation {
  readonly [execPolicyEvaluationBrand]: true
  readonly decision: HbsExecPolicyDecision
  readonly command: string
  readonly segments: readonly (readonly string[])[]
  readonly matchedAllowRule: boolean
  readonly matchedManagedRule: boolean
  /** Stable Skip authority: true only when every parsed segment matched an explicit Allow rule. */
  readonly bypassSandbox: boolean
  readonly proposedPrefixRule?: readonly string[]
  readonly reason: string
}

export interface HbsExecPolicyApprovalReceipt {
  readonly [execPolicyReceiptBrand]: true
  readonly sessionId: string
  readonly turnId: string
  readonly permissionStateDigest: `sha256:${string}`
  readonly providerToolCallIdentity: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
  readonly canonicalWorkdir: string
  readonly command: string
}

export type HbsExecPolicyPersistence = Readonly<{
  load(): readonly (readonly string[])[]
  save(value: readonly (readonly string[])[]): void
  loadHostExecutables?(): HbsExecPolicyHostExecutables
}>

let persistence: HbsExecPolicyPersistence | undefined

export function installHbsExecPolicyPersistence(port: HbsExecPolicyPersistence): () => void {
  persistence = port
  return () => { if (persistence === port) persistence = undefined }
}

function patternMatches(pattern: readonly string[], command: readonly string[]): boolean {
  return pattern.length > 0
    && pattern.length <= command.length
    && pattern.every((token, index) => token === command[index])
}

function rulesForExecPolicySegment(input: Readonly<{
  segment: readonly string[]
  allowRules: readonly (readonly string[])[]
  hostExecutables: HbsExecPolicyHostExecutables
}>): Readonly<{ explicitlyAllowed: boolean }> {
  if (input.allowRules.some(rule => patternMatches(rule, input.segment))) return { explicitlyAllowed: true }
  const resolved = resolveHbsExecPolicyHostExecutableCommand(input.segment, input.hostExecutables)
  return { explicitlyAllowed: Boolean(resolved && input.allowRules.some(rule => patternMatches(rule, resolved))) }
}

function prefixRuleMatchesWithHostExecutable(
  pattern: readonly string[],
  command: readonly string[],
  hostExecutables: HbsExecPolicyHostExecutables,
): boolean {
  if (patternMatches(pattern, command)) return true
  const resolved = resolveHbsExecPolicyHostExecutableCommand(command, hostExecutables)
  return resolved ? patternMatches(pattern, resolved) : false
}

function executableName(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const basename = platform === 'win32'
    ? value.replace(/^.*[\\/]/u, '')
    : value.replace(/^.*\//u, '')
  if (platform !== 'win32') return basename
  const lower = basename.replace(/[A-Z]/gu, (character) => character.toLowerCase())
  for (const suffix of ['.exe', '.cmd', '.bat', '.com']) {
    if (lower.endsWith(suffix)) return lower.slice(0, -suffix.length)
  }
  return lower
}

function safeGit(words: readonly string[]): boolean {
  let subcommandIndex = -1
  let skipNext = false
  for (let index = 1; index < words.length; index += 1) {
    if (skipNext) {
      skipNext = false
      continue
    }
    const word = words[index]!
    if (
      word === '-C'
      || word === '-c'
      || word === '--config-env'
      || word === '--exec-path'
      || word === '--git-dir'
      || word === '--namespace'
      || word === '--super-prefix'
      || word === '--work-tree'
    ) {
      skipNext = true
      continue
    }
    if (
      word.startsWith('--config-env=')
      || word.startsWith('--exec-path=')
      || word.startsWith('--git-dir=')
      || word.startsWith('--namespace=')
      || word.startsWith('--super-prefix=')
      || word.startsWith('--work-tree=')
      || ((word.startsWith('-C') || word.startsWith('-c')) && word.length > 2)
    ) continue
    if (word === '--' || word.startsWith('-')) continue
    if (['status', 'log', 'diff', 'show', 'branch'].includes(word)) subcommandIndex = index
    break
  }
  if (subcommandIndex < 1) return false
  const unsafeGlobal = (word: string) => word === '-C'
    || (word.startsWith('-C') && word.length > 2)
    || word === '-c'
    || (word.startsWith('-c') && word.length > 2)
    || word === '-p'
    || word === '--config-env'
    || word.startsWith('--config-env=')
    || word === '--exec-path'
    || word.startsWith('--exec-path=')
    || word === '--git-dir'
    || word.startsWith('--git-dir=')
    || word === '--namespace'
    || word.startsWith('--namespace=')
    || word === '--paginate'
    || word === '--super-prefix'
    || word.startsWith('--super-prefix=')
    || word === '--work-tree'
    || word.startsWith('--work-tree=')
  if (words.slice(1, subcommandIndex).some(unsafeGlobal)) return false
  const subcommand = words[subcommandIndex]!
  const args = words.slice(subcommandIndex + 1)
  if (args.some((word) => word === '--ext-diff'
    || word === '--textconv'
    || /^(?:--output|--exec)(?:=|$)/u.test(word))) return false
  if (subcommand !== 'branch') return true
  if (args.length === 0) return true
  return args.every((word) => /^(?:--list|-l|--show-current|-a|--all|-r|--remotes|-v|-vv|--verbose|--format=.*)$/u.test(word))
}

function isStableSafePowerShellSegment(words: readonly string[]): boolean {
  const command = (words[0] ?? '')
    .replace(/^[()]+|[()]+$/gu, '')
    .replace(/^-+/u, '')
    .toLowerCase()
  if (['echo', 'write-output', 'write-host', 'dir', 'ls', 'get-childitem', 'gci', 'cat', 'type', 'gc', 'get-content', 'select-string', 'sls', 'findstr', 'measure-object', 'measure', 'get-location', 'gl', 'pwd', 'test-path', 'tp', 'resolve-path', 'rvpa', 'select-object', 'select', 'get-item'].includes(command)) {
    return !words.some((word) => /^(?:set-content|add-content|out-file|new-item|remove-item|move-item|copy-item|rename-item|start-process|stop-process)$/iu.test(word.replace(/^[(-]+|[)]+$/gu, '')))
  }
  if (command === 'git') return safeGit(words)
  if (command === 'rg') return !words.slice(1).some((word) => /^(?:--pre(?:=|$)|--hostname-bin(?:=|$)|--search-zip$|-z$)/iu.test(word))
  return false
}

function safeGenericSegment(words: readonly string[]): boolean {
  const command = executableName(words[0] ?? '')
  if ([
    'cat', 'cd', 'cut', 'echo', 'expr', 'false', 'grep', 'head', 'id', 'ls', 'nl',
    'paste', 'pwd', 'rev', 'seq', 'stat', 'tail', 'tr', 'true', 'uname', 'uniq',
    'wc', 'which', 'whoami',
  ].includes(command)) return true
  if (command === 'base64') {
    return !words.slice(1).some((argument) => (
      argument === '-o'
      || argument === '--output'
      || argument.startsWith('--output=')
      || (argument.startsWith('-o') && argument !== '-o')
    ))
  }
  if (command === 'find') {
    const unsafe = new Set([
      '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fls', '-fprint',
      '-fprint0', '-fprintf',
    ])
    return !words.some((argument) => unsafe.has(argument))
  }
  if (command === 'rg') {
    return !words.slice(1).some((argument) => (
      argument === '--search-zip'
      || argument === '-z'
      || argument === '--pre'
      || argument.startsWith('--pre=')
      || argument === '--hostname-bin'
      || argument.startsWith('--hostname-bin=')
    ))
  }
  if (command === 'git') return safeGit(words)
  return command === 'sed'
    && words.length <= 4
    && words[1] === '-n'
    && /^(?:\d+,)?\d+p$/u.test(words[2] ?? '')
}

type ExecPolicyCommandOrigin = 'generic' | 'powershell'

interface ParsedExecPolicyCommands {
  readonly segments: readonly (readonly string[])[]
  readonly origin: ExecPolicyCommandOrigin
}

function shellInvocation(
  shell: ReturnType<typeof execPolicyShell>,
  login: boolean | undefined,
  command: string,
): readonly string[] {
  if (shell.kind === 'powershell') {
    return Object.freeze([
      shell.program,
      ...(login === true ? [] : ['-NoProfile']),
      '-Command',
      command,
    ])
  }
  if (shell.kind === 'cmd') return Object.freeze([shell.program, '/c', command])
  return Object.freeze([shell.program, login === true ? '-lc' : '-c', command])
}

async function commandsForExecPolicy(input: Readonly<{
  command: string
  shell: ReturnType<typeof execPolicyShell>
  login?: boolean
}>): Promise<ParsedExecPolicyCommands> {
  const invocation = shellInvocation(input.shell, input.login, input.command)
  if (input.shell.kind === 'powershell') {
    const parsed = await tryParseHbsPowerShellAstCommands(input.shell.program, input.command)
    if (parsed?.length) return Object.freeze({
      segments: parsed,
      origin: 'powershell' as const,
    })
  }
  if (input.shell.kind === 'posix') {
    const parsed = await analyzeHbsBashAst(input.command)
    if (parsed?.plainCommands?.length) return Object.freeze({
      segments: parsed.plainCommands,
      origin: 'generic' as const,
    })
    return Object.freeze({
      segments: Object.freeze([invocation]),
      origin: 'generic' as const,
    })
  }
  return Object.freeze({
    segments: Object.freeze([invocation]),
    origin: 'generic' as const,
  })
}

function isPlainPowerShellWebLaunch(words: readonly string[]): boolean {
  const [invocation, ...args] = words
  const name = invocation?.toLowerCase().replace(/^microsoft\.powershell\.management\\/u, '')
  if (name !== 'start-process' && name !== 'start' && name !== 'saps') return false
  const targets = args[0]?.toLowerCase() === '-filepath' ? args.slice(1) : args
  const [target] = targets
  return targets.length === 1 && target !== undefined
    && /^https?:\/\//iu.test(target) && !/[\s"\\]/u.test(target) && URL.canParse(target)
}

async function stableHeuristicDecision(input: Readonly<{
  command: readonly string[]
  origin: ExecPolicyCommandOrigin
  approvalPolicy: HbsTurnPermissionState['approvalPolicy']
  sandboxPermissions: ShellCommandInput['sandbox_permissions']
  sandboxMode?: HbsTurnPermissionState['sandboxMode']
}>): Promise<Readonly<{ decision: HbsExecPolicyDecision; reason: string }>> {
  const dangerous = input.origin === 'powershell'
    ? dangerousPowerShellWordsMatch(input.command)
    : await dangerousCommandMatch(input.command)
  const knownSafe = input.origin === 'powershell'
    ? isStableSafePowerShellSegment(input.command)
    : safeGenericSegment(input.command)
  if (knownSafe && input.approvalPolicy === 'untrusted') {
    return Object.freeze({
      decision: 'allow' as const,
      reason: input.origin === 'powershell'
        ? 'exec_policy_stable_windows_safelist'
        : 'exec_policy_stable_known_safe_command',
    })
  }
  const allowsWebLaunch = input.origin === 'powershell'
    && input.approvalPolicy === 'never'
    && input.sandboxMode === 'danger-full-access'
    && isPlainPowerShellWebLaunch(input.command)
  if (dangerous && !allowsWebLaunch) return Object.freeze({
    decision: input.approvalPolicy === 'never' ? 'forbidden' as const : 'prompt' as const,
    reason: dangerous === 'forced-rm'
      ? 'exec_policy_dangerous_forced_rm'
      : 'exec_policy_dangerous_command',
  })
  if (input.approvalPolicy === 'never') return Object.freeze({
    decision: 'allow' as const,
    reason: 'exec_policy_never_relies_on_sandbox',
  })
  if (input.approvalPolicy === 'untrusted') return Object.freeze({
    decision: 'prompt' as const,
    reason: 'exec_policy_untrusted_command',
  })
  if (input.sandboxMode === 'danger-full-access') return Object.freeze({
    decision: 'allow' as const,
    reason: 'exec_policy_on_request_unrestricted_command',
  })
  return Object.freeze({
    decision: input.sandboxPermissions === 'use_default'
      || input.sandboxPermissions === undefined
      ? 'allow' as const
      : 'prompt' as const,
    reason: input.sandboxPermissions === 'use_default'
      || input.sandboxPermissions === undefined
      ? 'exec_policy_on_request_sandboxed_command'
      : 'exec_policy_on_request_sandbox_override',
  })
}

const BANNED_PREFIXES = Object.freeze([
  ['/bin/bash'], ['/bin/bash', '-c'], ['/bin/bash', '-lc'],
  ['/bin/sh'], ['/bin/sh', '-c'], ['/bin/sh', '-lc'],
  ['/bin/zsh'], ['/bin/zsh', '-c'], ['/bin/zsh', '-lc'],
  ['Rscript'], ['bash'], ['bash', '-c'], ['bash', '-lc'],
  ['bun'], ['bun', '-e'], ['bun', 'run'], ['bunx'],
  ['cmd'], ['cmd', '/c'], ['cmd', '/k'],
  ['cmd.exe'], ['cmd.exe', '/c'], ['cmd.exe', '/k'],
  ['dash'], ['dash', '-c'], ['deno'], ['deno', 'eval'], ['env'],
  ['fish'], ['fish', '-c'], ['git'], ['julia'], ['julia', '-e'],
  ['ksh'], ['ksh', '-c'], ['lua'], ['lua', '-e'],
  ['node'], ['node', '-e'], ['nodejs'], ['nodejs', '-e'],
  ['npm', 'run'], ['npx'], ['osascript'], ['perl'], ['perl', '-e'],
  ['php'], ['php', '-r'], ['pnpm', 'run'], ['pnpx'],
  ['powershell'], ['powershell', '-Command'], ['powershell', '-EncodedCommand'],
  ['powershell', '-File'], ['powershell', '-NoProfile'], ['powershell', '-NoProfile', '-Command'], ['powershell', '-c'],
  ['powershell.exe'], ['powershell.exe', '-Command'],
  ['powershell.exe', '-EncodedCommand'], ['powershell.exe', '-File'], ['powershell.exe', '-NoProfile'], ['powershell.exe', '-NoProfile', '-Command'], ['powershell.exe', '-c'],
  ['pwsh'], ['pwsh', '-Command'], ['pwsh', '-EncodedCommand'], ['pwsh', '-File'], ['pwsh', '-NoProfile'], ['pwsh', '-NoProfile', '-Command'],
  ['pwsh', '-c'], ['pwsh', '-e'], ['pwsh', '-ec'], ['pwsh', '-f'],
  ['py'], ['py', '-3'], ['pypy'], ['pypy3'], ['python'], ['python', '-'],
  ['python', '-c'], ['python3'], ['python3', '-'], ['python3', '-c'],
  ['pythonw'], ['pyw'], ['rm'], ['ruby'], ['ruby', '-e'],
  ['sh'], ['sh', '-c'], ['sh', '-lc'], ['sudo'], ['uvx'], ['yarn', 'run'],
  ['zsh'], ['zsh', '-c'], ['zsh', '-lc'],
] as const)

function normalizeBannedHeadToken(token: string): string {
  const leaf = token.replace(/\\/gu, '/').split('/').pop() ?? token
  return leaf.toLowerCase().replace(/\.exe$/u, '')
}

const BANNED_HEAD_EXECUTABLES = new Set(
  BANNED_PREFIXES
    .filter((entry) => entry.length === 1)
    .map((entry) => normalizeBannedHeadToken(entry[0])),
)

function isBannedSuggestion(prefix: readonly string[]): boolean {
  if (prefix.length === 0) return true
  const head = normalizeBannedHeadToken(prefix[0]!)
  if (prefix.length === 1 && BANNED_HEAD_EXECUTABLES.has(head)) return true
  return BANNED_PREFIXES.some((banned) => banned.length === prefix.length
    && normalizeBannedHeadToken(banned[0]) === head
    && banned.slice(1).every((token, index) => token.toLowerCase() === prefix[index + 1]!.toLowerCase()))
}

function validPrefixRule(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  if (value.some((token) => typeof token !== 'string' || !token || /[\0\r\n]/u.test(token))) return undefined
  const prefix = Object.freeze([...(value as string[])])
  return isBannedSuggestion(prefix) ? undefined : prefix
}

function issueEvaluation(input: Omit<
  HbsExecPolicyEvaluation,
  typeof execPolicyEvaluationBrand | 'bypassSandbox'
> & { readonly bypassSandbox?: boolean }): Readonly<HbsExecPolicyEvaluation> {
  const value = Object.freeze({
    [execPolicyEvaluationBrand]: true as const,
    ...input,
    bypassSandbox: input.bypassSandbox === true,
  })
  issuedEvaluations.add(value)
  return value
}

export async function evaluateHbsExecPolicy(input: Readonly<{
  command: string
  shell?: ShellCommandInput['shell']
  login?: boolean
  approvalPolicy: HbsTurnPermissionState['approvalPolicy']
  granularApprovalPolicy?: Readonly<HbsGranularApprovalPolicy>
  sandboxPermissions: ShellCommandInput['sandbox_permissions']
  sandboxMode?: HbsTurnPermissionState['sandboxMode']
  model?: string
  prefixRule?: unknown
  commandExecution?: 'default' | 'ask' | 'allowlist' | 'auto'
}>): Promise<Readonly<HbsExecPolicyEvaluation>> {
  const shell = execPolicyShell(input.shell)
  const parsed = await commandsForExecPolicy({
    command: input.command,
    shell,
    ...(input.login === undefined ? {} : { login: input.login }),
  })
  // Full Access (Turbo): run all commands without restrictions or heuristic blocks.
  if (input.sandboxMode === 'danger-full-access' && input.approvalPolicy === 'never') {
    return issueEvaluation({
      decision: 'allow',
      command: input.command,
      segments: parsed.segments,
      matchedAllowRule: false,
      matchedManagedRule: false,
      reason: 'exec_policy_full_access_unrestricted',
    })
  }
  const allowRules = persistence?.load() ?? []
  const hostExecutables = normalizeHbsExecPolicyHostExecutables(persistence?.loadHostExecutables?.())
  const matchedManagedRule = false
  let allExplicitlyAllowed = parsed.segments.length > 0
  let aggregateDecision: HbsExecPolicyDecision = 'allow'
  let aggregateReason = 'exec_policy_policy_does_not_require_trust'
  let firstPromptSegment: readonly string[] | undefined
  for (const segment of parsed.segments) {
    const ruleMatches = rulesForExecPolicySegment({
      segment,
      allowRules,
      hostExecutables,
    })
    if (ruleMatches.explicitlyAllowed) continue
    allExplicitlyAllowed = false
    const heuristic = await stableHeuristicDecision({
      command: segment,
      origin: parsed.origin,
      approvalPolicy: input.commandExecution === 'auto' && input.approvalPolicy !== 'never' ? 'on-request' : input.approvalPolicy,
      sandboxPermissions: input.sandboxPermissions,
      ...(input.sandboxMode === undefined ? {} : { sandboxMode: input.sandboxMode }),
    })
    if (
      heuristic.decision === 'prompt'
      && hbsGranularApprovalFlowEnabled(
        input.granularApprovalPolicy,
        'sandbox_approval',
      ) === false
    ) return issueEvaluation({
      decision: 'forbidden',
      command: input.command,
      segments: parsed.segments,
      matchedAllowRule: false,
      matchedManagedRule,
      reason: heuristic.reason === 'exec_policy_dangerous_forced_rm'
        ? 'rm -f style commands are not permitted. Use a safer approach'
        : 'approval required by policy, but AskForApproval::Granular.sandbox_approval is false',
    })
    if (heuristic.decision === 'forbidden') return issueEvaluation({
      decision: 'forbidden',
      command: input.command,
      segments: parsed.segments,
      matchedAllowRule: false,
      matchedManagedRule,
      reason: heuristic.reason,
    })
    if (heuristic.decision === 'prompt' && aggregateDecision === 'allow') {
      aggregateDecision = 'prompt'
      aggregateReason = heuristic.reason
      firstPromptSegment = segment
    } else if (aggregateDecision === 'allow') {
      aggregateReason = heuristic.reason
    }
  }
  const configuredPrefix = input.commandExecution === 'allowlist' ? validPrefixRule(input.prefixRule) : undefined
  const configuredPrefixCoversAll = configuredPrefix && parsed.segments.every(segment => prefixRuleMatchesWithHostExecutable(configuredPrefix, segment, hostExecutables))
  if ((input.commandExecution === 'ask' || input.commandExecution === 'allowlist') && !allExplicitlyAllowed) return issueEvaluation({
    decision: 'prompt', command: input.command, segments: parsed.segments,
    matchedAllowRule: allExplicitlyAllowed, matchedManagedRule,
    reason: 'exec_policy_user_setting',
    ...(configuredPrefixCoversAll ? { proposedPrefixRule: configuredPrefix } : {}),
  })
  if (allExplicitlyAllowed) return issueEvaluation({
    decision: 'allow',
    command: input.command,
    segments: parsed.segments,
    matchedAllowRule: true,
    matchedManagedRule: false,
    bypassSandbox: true,
    reason: 'exec_policy_allow_prefix_match',
  })
  if (aggregateDecision === 'allow') return issueEvaluation({
    decision: 'allow',
    command: input.command,
    segments: parsed.segments,
    matchedAllowRule: false,
    matchedManagedRule,
    reason: aggregateReason,
  })
  const requested = validPrefixRule(input.prefixRule)
  const requestedCoversAll = requested
    && !matchedManagedRule
    && parsed.segments.every((segment) => prefixRuleMatchesWithHostExecutable(
      requested,
      segment,
      hostExecutables,
    ))
  const proposed = requestedCoversAll
    ? requested
    : !matchedManagedRule && firstPromptSegment
      ? validPrefixRule(firstPromptSegment)
      : undefined
  return issueEvaluation({
    decision: 'prompt',
    command: input.command,
    segments: parsed.segments,
    matchedAllowRule: false,
    matchedManagedRule,
    ...(proposed ? { proposedPrefixRule: proposed } : {}),
    reason: aggregateReason,
  })
}

function execPolicyShell(value: string | undefined): Readonly<{
  kind: 'powershell' | 'cmd' | 'posix'
  program: string
}> {
  if (!value) return Object.freeze({ kind: 'powershell', program: 'powershell' })
  const basename = value.replace(/^.*[\\/]/u, '').replace(/\.[^.]*$/u, '').toLowerCase()
  if (basename === 'powershell' || basename === 'pwsh') {
    return Object.freeze({ kind: 'powershell', program: value })
  }
  if (basename === 'bash' || basename === 'zsh' || basename === 'sh') {
    return Object.freeze({ kind: 'posix', program: value })
  }
  return Object.freeze({ kind: 'cmd', program: basename === 'cmd' ? value : 'cmd' })
}

export function isIssuedHbsExecPolicyEvaluationForCommand(
  value: unknown,
  command: string,
): value is Readonly<HbsExecPolicyEvaluation> {
  return Boolean(value) && typeof value === 'object'
    && issuedEvaluations.has(value as object)
    && (value as HbsExecPolicyEvaluation).command === command
}

export function rememberHbsExecPolicyAllowPrefix(prefix: unknown): boolean {
  const normalized = validPrefixRule(prefix)
  if (!normalized || !persistence) return false
  const current = persistence.load()
  if (current.some((rule) => JSON.stringify(rule) === JSON.stringify(normalized))) return true
  const next = Object.freeze([...current.map((rule) => Object.freeze([...rule])), normalized])
  persistence.save(next)
  return persistence.load().some((rule) => JSON.stringify(rule) === JSON.stringify(normalized))
}

export function issueHbsExecPolicyApprovalReceipt(input: Readonly<{
  permissionState: Readonly<HbsTurnPermissionState>
  evaluation: Readonly<HbsExecPolicyEvaluation>
  providerToolCallIdentity: string
  capabilityId: string
  args: Readonly<Record<string, unknown>>
  canonicalWorkdir: string
  /** Legacy caller metadata; stable approval receipts are one-shot, not time-limited. */
  expiresAtMs?: number
}>): Readonly<HbsExecPolicyApprovalReceipt> | null {
  const invocationDigest = createHbsToolInvocationDigest(input.capabilityId, input.args)
  if (
    !isIssuedHbsTurnPermissionState(input.permissionState)
    || !isIssuedHbsExecPolicyEvaluationForCommand(input.evaluation, input.evaluation.command)
    || input.evaluation.decision === 'forbidden'
    || !invocationDigest
    || !input.canonicalWorkdir
  ) return null
  const receipt = Object.freeze({
    [execPolicyReceiptBrand]: true as const,
    sessionId: input.permissionState.sessionId,
    turnId: input.permissionState.turnId,
    permissionStateDigest: input.permissionState.stateDigest,
    providerToolCallIdentity: input.providerToolCallIdentity,
    capabilityId: input.capabilityId,
    invocationDigest,
    canonicalWorkdir: input.canonicalWorkdir,
    command: input.evaluation.command,
  })
  issuedReceipts.add(receipt)
  return receipt
}

export function consumeHbsExecPolicyApprovalReceipt(input: Readonly<{
  receipt: unknown
  permissionState: Readonly<HbsTurnPermissionState>
  providerToolCallIdentity: string
  capabilityId: string
  args: Readonly<Record<string, unknown>>
  canonicalWorkdir: string
  command: string
}>): boolean {
  if (!input.receipt || typeof input.receipt !== 'object'
    || !issuedReceipts.has(input.receipt) || consumedReceipts.has(input.receipt)
    || !isIssuedHbsTurnPermissionState(input.permissionState)) return false
  const receipt = input.receipt as HbsExecPolicyApprovalReceipt
  const invocationDigest = createHbsToolInvocationDigest(input.capabilityId, input.args)
  if (!invocationDigest
    || receipt.sessionId !== input.permissionState.sessionId
    || receipt.turnId !== input.permissionState.turnId
    || receipt.permissionStateDigest !== input.permissionState.stateDigest
    || receipt.providerToolCallIdentity !== input.providerToolCallIdentity
    || receipt.capabilityId !== input.capabilityId
    || receipt.invocationDigest !== invocationDigest
    || receipt.canonicalWorkdir !== input.canonicalWorkdir
    || receipt.command !== input.command) return false
  consumedReceipts.add(input.receipt)
  return true
}
