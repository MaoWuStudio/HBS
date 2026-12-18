/// <reference types="vite/client" />
// SPDX-License-Identifier: MPL-2.0

import type { WorkbenchApi } from '../electron/preload'

declare global {
  interface Window {
    workbench: WorkbenchApi
  }
}

export {}
