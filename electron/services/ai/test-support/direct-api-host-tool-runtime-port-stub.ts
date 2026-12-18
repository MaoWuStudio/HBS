// SPDX-License-Identifier: MPL-2.0
import {
  installDirectApiHostToolRuntimePort,
} from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'

/** Test-only AI-owner seam for Direct API tool-loop composition tests. */
export function installDirectApiHostToolRuntimePortStub(): void {
  installDirectApiHostToolRuntimePort({
    resolveCurrentRevision: () => ({ state: 'not_applicable' }),
    shouldIgnorePreviousObservationFailure: () => false,
    projectRuntimeHarnessToolResult: () => {
      throw new Error('Private session tools do not use Runtime capability projection.')
    },
    runtimeCapabilityRecoveryGuardPolicy: () => ({
      action: 'stop',
      repeatPolicy: 'side_effecting',
    }),
    projectRuntimeCommandOutputPreview: () => {
      throw new Error('Private session tools do not use command output projection.')
    },
  })
}
