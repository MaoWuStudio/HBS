// SPDX-License-Identifier: MPL-2.0
import { useEffect } from 'react'

/** Loading the connection is separate from the first-paint UI; Main waits for its readiness handshake. */
export function useRendererSettingsBridge(): void {
  useEffect(() => {
    let current = true, disconnect: (() => void) | undefined
    void import('./rendererSettingsConnection').then((module) => {
      if (current) disconnect = module.connectRendererSettingsBridge()
    }).catch(() => { /* Main reports an unavailable preference owner until the view reconnects. */ })
    return () => { current = false; disconnect?.() }
  }, [])
}
