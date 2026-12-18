// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'
import { getConfigurationRevision, subscribeConfigurationRevision } from '../configuration/configurationReadCache'

/** Host changes invalidate open editors' read models without discarding their draft text. */
export function useAgentConfigurationRevision() {
  return useSyncExternalStore(subscribeConfigurationRevision, getConfigurationRevision, () => 0)
}
