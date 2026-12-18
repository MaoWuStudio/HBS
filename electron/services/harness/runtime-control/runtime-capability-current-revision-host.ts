// SPDX-License-Identifier: MPL-2.0
import { getPlanMountRevisionId } from '@shared/plans/planMountSnapshot'
import {
  resolveRuntimeCapabilityCurrentRevisionContext,
  type RuntimeCapabilityCurrentRevisionResolution,
} from './runtime-capability-current-revision'
import type { DirectApiRuntimeCapabilityGuardRequest } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { readPlanRecord } from '../../workspace/plans/plan-store-operations'
import {
  readWorkspaceFileCurrentRevision,
  RUNTIME_CURRENT_REVISION_MAX_BYTES,
} from '../../tools/workspace-files/runtime-capability-current-revision-observer'

export { RUNTIME_CURRENT_REVISION_MAX_BYTES }

export function resolveElectronRuntimeCapabilityCurrentRevisionContext(
  request: DirectApiRuntimeCapabilityGuardRequest,
): RuntimeCapabilityCurrentRevisionResolution {
  return resolveRuntimeCapabilityCurrentRevisionContext(request, {
    currentRevisionRef: request.recoveryGuard?.currentRevisionRef,
    resolvers: {
      readPlanCurrentRevision: (planId) => {
        const plan = readPlanRecord(planId)
        return plan ? getPlanMountRevisionId(plan) : null
      },
      readWorkspaceFileRevision: (input) => readWorkspaceFileCurrentRevision(input),
    },
  })
}
