// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext } from 'react'
import type { BrowserAccountWorkflowRequest, BrowserAccountWorkflowState } from '@shared/browser/browserAccountWorkflow'

export interface BrowserAccountUi {
  state: BrowserAccountWorkflowState
  error: string
  busy: boolean
  run(input: BrowserAccountWorkflowRequest): Promise<void>
}
export const BrowserAccountUiContext = createContext<BrowserAccountUi | null>(null)
export const useBrowserAccountUi = () => useContext(BrowserAccountUiContext)
