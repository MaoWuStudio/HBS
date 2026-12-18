// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCommandEffectiveSandboxProfile,
  RuntimeCommandShell,
} from './runtimeCommandInvocation'
export const RUNTIME_COMMAND_RESOLVED_INVOCATION_SCHEMA_VERSION = 1 as const

export interface RuntimeCommandFilesystemIdentity {
  /**
   * Node/libuv Host filesystem identity: zero-extended Windows
   * BY_HANDLE_FILE_INFORMATION volume serial, padded to the wire width.
   */
  volumeSerialNumber: string
  /** Zero-extended Windows 64-bit file index exposed by Node as stat.ino. */
  fileId: string
  linkCount: number
}

export interface RuntimeCommandExecutableIdentity extends RuntimeCommandFilesystemIdentity {
  sha256: string
  byteLength: number
}

export type RuntimeCommandNetworkPolicy = 'not_enforced'
export type RuntimeCommandNetworkPolicyHash = `sha256:${string}`

export type RuntimeCommandCwdAccess = 'read' | 'write'
export type RuntimeCommandCwdLocation = 'workspace' | 'external'

export interface RuntimeCommandResolvedCwd {
  absolutePath: string
  access: RuntimeCommandCwdAccess
  /** Host-observed canonical location; this is not an execution grant. */
  location: RuntimeCommandCwdLocation
  insideWorkspace: boolean
  /** Lexical Location containment before canonical symlink/junction resolution. */
  lexicallyInsideWorkspace?: boolean
  scopeRoot: string
  scopeRelativePath: string
}

export interface RuntimeCommandResolvedEnvironment {
  baseline: Readonly<{
    schemaVersion: 1
    kind:
      | 'restricted-private-profile'
      | 'full-access-sanitized-host-profile'
      | 'shell-environment-policy'
    /** Canonical Host-selected key names only; no values enter the plan. */
    entryKeys: readonly string[]
    /** Keyed digest of exact key/presence/value tuples captured before dispatch. */
    entriesDigest: string
  }>
  /**
   * Value-free Host-created names synthesized at dispatch by the native
   * restricted runtime. Full-access and non-Windows plans bind an empty list.
   */
  runtimeManagedEntryKeys: readonly string[]
  requestedRefs: readonly string[]
  presentRefs: readonly string[]
  missingRefs: readonly string[]
  redactedValues: Readonly<Record<string, '[REDACTED]' | '[UNSET]'>>
  /** Keyed Host digest. The HMAC key and source values never enter the plan. */
  environmentHash: string
  /** Required Host policy; actual enforcement is recorded only by the attempt. */
  networkPolicy: RuntimeCommandNetworkPolicy
  /** Stable digest of a versioned policy object containing no paths or secrets. */
  networkPolicyHash: RuntimeCommandNetworkPolicyHash
}

export interface RuntimeCommandResolvedHostPath {
  /** Host PATH plus required runtime directories, resolved for this spawn. */
  policy: 'host_path_v1'
  toolFamily: RuntimeCommandHostPathToolFamily
  key: 'Path' | 'PATH'
  value: string
  directories: readonly string[]
  pathext?: string
}

export type RuntimeCommandHostPathToolFamily =
  | 'powershell-shell'
  | 'cmd-shell'
  | 'git-bash-shell'
  | 'git'
  | 'node'
  | 'node-package'
  | 'python'
  | 'rust'
  | 'go'
  | 'dotnet'
  | 'generic'

/** A non-PATH directory needed by the selected process image at spawn time. */
export interface RuntimeCommandResolvedExecutionSupportRoot {
  path: string
}

export interface RuntimeCommandResolvedInvocationPlan {
  schemaVersion: typeof RUNTIME_COMMAND_RESOLVED_INVOCATION_SCHEMA_VERSION
  shell: RuntimeCommandShell
  effectiveSandboxProfile: RuntimeCommandEffectiveSandboxProfile
  cwd: RuntimeCommandResolvedCwd
  /** Absolute Host-resolved process image. Never a PATH lookup token. */
  executablePath: string
  /** Absolute requested tool. For .cmd/.bat this differs from executablePath. */
  targetExecutablePath: string
  executionSupportRoots: readonly RuntimeCommandResolvedExecutionSupportRoot[]
  argv: readonly string[]
  hostPath: RuntimeCommandResolvedHostPath
  environment: RuntimeCommandResolvedEnvironment
}
