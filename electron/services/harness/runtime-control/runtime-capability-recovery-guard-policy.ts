// SPDX-License-Identifier: MPL-2.0
import type { RuntimeCapabilityActionKind } from '@shared/runtime/runtimeCapability'
import { isReadOnlyActionKind } from '@shared/runtime/capabilities/runtimeCapabilityActionKind'
import {
  classifyRuntimeToolActionKind,
  type RuntimeCapabilityActionClassifierInput,
} from '@shared/tools/runtimeCapabilityActionClassifier'
import type { RuntimeRecoveryGuardAction, RuntimeRecoveryGuardRepeatPolicy } from '@shared/runtime/recovery/runtimeRecoveryGuard'

export function runtimeCapabilityGuardRepeatPolicyForActionKind(
  kind: RuntimeCapabilityActionKind,
): RuntimeRecoveryGuardRepeatPolicy {
  return isReadOnlyActionKind(kind) ? 'idempotent_read' : 'side_effecting'
}

export function runtimeCapabilityGuardActionForActionKind(
  kind: RuntimeCapabilityActionKind,
): RuntimeRecoveryGuardAction {
  return isReadOnlyActionKind(kind) ? 'reobserve' : 'retry'
}

export function runtimeCapabilityGuardRepeatPolicy(
  input: RuntimeCapabilityActionClassifierInput,
): RuntimeRecoveryGuardRepeatPolicy {
  return runtimeCapabilityGuardRepeatPolicyForActionKind(classifyRuntimeToolActionKind(input))
}

export function runtimeCapabilityGuardAction(
  input: RuntimeCapabilityActionClassifierInput,
): RuntimeRecoveryGuardAction {
  return runtimeCapabilityGuardActionForActionKind(classifyRuntimeToolActionKind(input))
}
