// SPDX-License-Identifier: MPL-2.0
import { ProviderManager } from '../../ai/provider-manager'

export type SelectionAiProviderManager = Pick<
  ProviderManager,
  | 'configureForExecutionRoute'
  | 'sendRoutedMessage'
  | 'stop'
  | 'destroyAll'
> & Partial<Pick<
  ProviderManager,
  | 'getSessionContextHistoryOwnership'
  | 'getSessionProviderName'
  | 'hasSessionHarnessCoreModel'
  | 'acquireHarnessCoreSessionModelLease'
>>

export function createSelectionAiProviderManager(): SelectionAiProviderManager {
  return new ProviderManager()
}
