// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { createHbsToolInvocationDigest } from '../permissions/baseline-tool-execution-grant'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'

const manualGrantBrand: unique symbol = Symbol('manual-workbench-workspace-capability-grant')
const issuedGrants = new WeakSet<object>()
const consumedGrants = new WeakSet<object>()

export interface ManualWorkbenchWorkspaceCapabilityGrant {
  readonly [manualGrantBrand]: true
  readonly schemaVersion: 1
  readonly kind: 'manual_workbench_user_action'
  readonly contextId: string
  readonly sessionId: string
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly capabilityId: string
  readonly invocationDigest: `sha256:${string}`
}

function sameHostPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

export function issueManualWorkbenchWorkspaceCapabilityGrant(input: Readonly<{
  executionContext: Readonly<ToolExecutionContext>
  capabilityId: unknown
  args: unknown
}>): Readonly<ManualWorkbenchWorkspaceCapabilityGrant> | null {
  const context = input.executionContext
  const capabilityId = typeof input.capabilityId === 'string' ? input.capabilityId.trim() : ''
  const invocationDigest = createHbsToolInvocationDigest(capabilityId, input.args)
  if (
    !capabilityId
    || !invocationDigest
    || !isCurrentMainWorkspaceToolExecutionContext(context)
    || context.actor !== 'user'
    || context.persistence !== 'runtime'
    || !context.sessionId
    || !context.workspaceId
    || !context.workspaceRoot
  ) return null
  const grant: ManualWorkbenchWorkspaceCapabilityGrant = Object.freeze({
    [manualGrantBrand]: true as const,
    schemaVersion: 1,
    kind: 'manual_workbench_user_action',
    contextId: context.contextId,
    sessionId: context.sessionId,
    workspaceId: context.workspaceId,
    workspaceRoot: context.workspaceRoot,
    capabilityId,
    invocationDigest,
  })
  issuedGrants.add(grant)
  return grant
}

export function consumeManualWorkbenchWorkspaceCapabilityGrant(input: Readonly<{
  grant: unknown
  executionContext: Readonly<ToolExecutionContext>
  capabilityId: unknown
  args: unknown
}>): boolean {
  const grant = input.grant
  const context = input.executionContext
  if (
    !grant
    || typeof grant !== 'object'
    || !issuedGrants.has(grant)
    || consumedGrants.has(grant)
    || !isCurrentMainWorkspaceToolExecutionContext(context)
  ) return false
  const candidate = grant as ManualWorkbenchWorkspaceCapabilityGrant
  const capabilityId = typeof input.capabilityId === 'string' ? input.capabilityId.trim() : ''
  const invocationDigest = createHbsToolInvocationDigest(capabilityId, input.args)
  if (
    !capabilityId
    || !invocationDigest
    || context.actor !== 'user'
    || context.persistence !== 'runtime'
    || candidate.kind !== 'manual_workbench_user_action'
    || candidate.contextId !== context.contextId
    || candidate.sessionId !== context.sessionId
    || candidate.workspaceId !== context.workspaceId
    || !context.workspaceRoot
    || !sameHostPath(candidate.workspaceRoot, context.workspaceRoot)
    || candidate.capabilityId !== capabilityId
    || candidate.invocationDigest !== invocationDigest
  ) return false
  consumedGrants.add(grant)
  return true
}
