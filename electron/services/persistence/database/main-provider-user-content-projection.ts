// SPDX-License-Identifier: MPL-2.0
import { getDb } from './app-database'
import { MainProviderUserContentProjectionStore, type MainProviderUserContentProjectionStoreLike } from './main-provider-user-content-store'

export type { MainProviderUserContentProjectionRecord } from './main-provider-user-content-store'

let defaultStore: MainProviderUserContentProjectionStoreLike | undefined

export function getMainProviderUserContentProjectionStore(): MainProviderUserContentProjectionStoreLike {
  defaultStore ??= new MainProviderUserContentProjectionStore(getDb)
  return defaultStore
}

export function resetMainProviderUserContentProjectionStoreForTest(): void {
  defaultStore = undefined
}
