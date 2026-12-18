// SPDX-License-Identifier: MPL-2.0
import { useEffect, useState, type ReactNode } from 'react'
import { BrowserAccountUiContext, type BrowserAccountUi } from './BrowserAccountWorkflowContext'
import { observeBrowserAccountUi } from './browserAccountWorkflowClient'

/** One Renderer projection; Main retains every request, answer and captured secret. */
export function BrowserAccountWorkflowProvider({ children }: { children: ReactNode }) {
  const [value, setValue] = useState<BrowserAccountUi>({ state: { logins: [], offers: [] }, error: '', busy: false, run: async () => {} })
  useEffect(() => observeBrowserAccountUi(setValue), [])
  return <BrowserAccountUiContext.Provider value={value}>{children}</BrowserAccountUiContext.Provider>
}
