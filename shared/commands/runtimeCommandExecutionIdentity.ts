// SPDX-License-Identifier: MPL-2.0
declare const runtimeCommandExecutionIdBrand: unique symbol
declare const runtimeCommandLeaseTokenHashBrand: unique symbol

export type RuntimeCommandExecutionId = string & {
  readonly [runtimeCommandExecutionIdBrand]: true
}

export type RuntimeCommandLeaseTokenHash = string & {
  readonly [runtimeCommandLeaseTokenHashBrand]: true
}

export interface RuntimeCommandExecutionLeaseBinding {
  readonly executionId: RuntimeCommandExecutionId
  readonly leaseTokenHash: RuntimeCommandLeaseTokenHash
  readonly leaseEpoch: 1
  readonly brokerEndpointRef: string
  takeLeaseToken(): string
  toJSON(): Readonly<{
    executionId: RuntimeCommandExecutionId
    leaseTokenHash: RuntimeCommandLeaseTokenHash
    leaseEpoch: 1
    brokerEndpointRef: string
  }>
}

export interface RuntimeCommandBackgroundedReceipt {
  readonly commandId: string
  readonly eventId: string
  readonly sequence: number
  readonly aggregateVersion: number
  readonly payloadSha256: string
}

/** Versions after a pending handoff commits and then exits, possibly via native termination. */
export function runtimeCommandCommittedHandoffTerminalVersions(pendingVersion: number): number[] {
  return [pendingVersion + 2, pendingVersion + 3]
}

/** Journal metadata when native settlement and host control did not advance in lockstep. */
export function reconcileRuntimeCommandTerminalVersion(
  control: Readonly<{ state: string; version: number; leaseEpoch: number }>,
  terminal: Readonly<{
    controlVersion: number; leaseEpoch: number; finalStateKnown: boolean
    targetProcessSpawnState?: string; reasonCode?: string
  }>,
): { nativeControlVersion: number; leaseEpoch?: number } | undefined {
  const nativeControlVersion = terminal.controlVersion
  if (terminal.leaseEpoch === control.leaseEpoch) {
    if (nativeControlVersion === control.version
      && (control.state === 'termination_requested' || control.state === 'handoff_pending')) {
      return { nativeControlVersion }
    }
    if (control.state === 'background_owned' && terminal.finalStateKnown
      && nativeControlVersion === control.version + 2
      && (terminal.reasonCode === 'runtime_command_completed' || terminal.reasonCode === 'runtime_command_failed')) {
      return { nativeControlVersion }
    }
  } else if (terminal.leaseEpoch === control.leaseEpoch + 1 && control.state === 'handoff_pending'
    && terminal.finalStateKnown && terminal.targetProcessSpawnState === 'started'
    && runtimeCommandCommittedHandoffTerminalVersions(control.version).includes(nativeControlVersion)) {
    return { nativeControlVersion, leaseEpoch: terminal.leaseEpoch }
  }
  return undefined
}
